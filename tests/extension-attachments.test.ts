import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { MAX_FRAME_BYTES } from "../src/protocol/frames.ts";

/**
 * 附件适配器护栏（node:vm 里执行真实 extension/*.js + 假 messenger）。
 *
 * 覆盖三个高风险点：
 *  1) getAttachmentFile 返回的是 File，必须 arrayBuffer() 取字节后按 256KB 分块；
 *  2) 缓存必须有上限与 LRU 淘汰——扩展是 persistent 单例，缓存无界 = 跨会话内存泄漏；
 *  3) base64 编码不依赖 btoa（vm 沙箱里没有），且必须与 Buffer 逐字节一致。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

function loadExtension(messenger: any): any {
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return sandbox.TBM;
}

/** 假 File：只有 arrayBuffer()，与 dom-file 的最小可用面一致。 */
function fakeFile(bytes: Uint8Array, name = "a.bin", type = "application/octet-stream") {
  return {
    name,
    type,
    size: bytes.length,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
  };
}

function attachmentMessenger(files: Record<string, Uint8Array | (() => any)>, calls?: any[]) {
  return {
    messages: {
      getAttachmentFile: async (messageId: string, partName: string) => {
        if (calls) calls.push([messageId, partName]);
        const hit = files[`${messageId}|${partName}`];
        if (hit instanceof Uint8Array) return fakeFile(hit);
        if (typeof hit === "function") return hit();
        throw Object.assign(new Error(`Part ${partName} not found in message ${messageId}.`), {});
      },
    },
  };
}

const bytes = (n: number, seed = 1) =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

// ---------- base64 ----------

test("bytesToBase64 与 Buffer 逐字节一致（含三种余数长度）", () => {
  const TBM = loadExtension({});
  for (const len of [0, 1, 2, 3, 4, 5, 6, 7, 255, 256, 1000]) {
    const buf = crypto.randomBytes(len);
    assert.equal(TBM.bytesToBase64(new Uint8Array(buf)), buf.toString("base64"), `len=${len} 编码不一致`);
  }
  // 上面这段跑在 node:vm 沙箱里（沙箱**没有** btoa），能通过就说明编码不依赖宿主 web 全局；
  // 再加一条静态断言，防止以后改回 btoa 时单测因为沙箱差异而变得不可靠。
  const src = fs.readFileSync(path.join(EXT_DIR, "adapters", "messages.js"), "utf8");
  assert.equal(/\bbtoa\s*\(/.test(src), false, "不应调用 btoa（MV3 worker / 沙箱里不一定有）");
});

// ---------- getAttachmentFile ----------

test("getAttachmentFile 返回 {size, chunkSize, totalChunks}，chunkSize 固定 256KB", async () => {
  const buf = bytes(600_000);
  const TBM = loadExtension(attachmentMessenger({ "m1|1.2": buf }));
  const meta = await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1.2" });
  assert.deepEqual({ ...meta }, { size: 600_000, chunkSize: 256 * 1024, totalChunks: 3 });
});

test("getAttachmentFile 缓存字节；attachment.chunk 按 index 切片且拼回原始字节", async () => {
  const buf = bytes(700_000, 7);
  const calls: any[] = [];
  const TBM = loadExtension(attachmentMessenger({ "m1|1.2": buf }, calls));
  const meta = await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1.2" });

  const parts: Buffer[] = [];
  for (let i = 0; i < meta.totalChunks; i++) {
    const chunk = await TBM.handlers["attachment.chunk"]({ messageId: "m1", partName: "1.2", index: i });
    assert.equal(chunk.index, i);
    parts.push(Buffer.from(chunk.base64, "base64"));
  }
  assert.deepEqual(Buffer.concat(parts), Buffer.from(buf));
  // 字节只从 TB 取一次：后续分块走缓存，不再打扰 TB
  assert.equal(calls.length, 1);
  // 每一块的**真实帧**（含 JSON 封装）都必须塞进 900KB 的 native messaging 帧上限
  for (let i = 0; i < meta.totalChunks; i++) {
    const chunk = await TBM.handlers["attachment.chunk"]({ messageId: "m1", partName: "1.2", index: i });
    const frame = { t: "res", id: "u-1", ok: true, data: chunk };
    const frameBytes = Buffer.byteLength(JSON.stringify(frame));
    assert.ok(frameBytes < MAX_FRAME_BYTES, `第 ${i} 块帧 ${frameBytes} 字节超过上限 ${MAX_FRAME_BYTES}`);
  }
});

test("attachment.chunk: 缓存缺失 / index 越界 / index 非法都报 BAD_REQUEST", async () => {
  const TBM = loadExtension(attachmentMessenger({ "m1|1": bytes(10) }));
  await assert.rejects(
    () => TBM.handlers["attachment.chunk"]({ messageId: "m1", partName: "1", index: 0 }),
    (e: any) => e.code === "BAD_REQUEST",
    "未缓存就取块必须报错（否则会静默回空）",
  );

  await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1" });
  for (const index of [1, 2, -1, 1.5, "0", undefined]) {
    await assert.rejects(
      () => TBM.handlers["attachment.chunk"]({ messageId: "m1", partName: "1", index }),
      (e: any) => e.code === "BAD_REQUEST",
      `未拦住 index=${String(index)}`,
    );
  }
});

test("getAttachmentFile: 缺参数 / 邮件不存在 / 分片不存在 / 解密失败 的错误码", async () => {
  const TBM = loadExtension(
    attachmentMessenger({
      "m2|1": () => {
        throw new Error("Message not found: m2.");
      },
      "m3|1": () => {
        throw new Error("Error decrypting message m3");
      },
    }),
  );
  for (const args of [{}, { messageId: "m1" }, { partName: "1" }, { messageId: " ", partName: "1" }]) {
    await assert.rejects(
      () => TBM.messages.getAttachmentFile(args),
      (e: any) => e.code === "BAD_REQUEST",
      `未拦住 ${JSON.stringify(args)}`,
    );
  }
  await assert.rejects(
    () => TBM.messages.getAttachmentFile({ messageId: "m2", partName: "1" }),
    (e: any) => e.code === "MESSAGE_NOT_FOUND",
  );
  await assert.rejects(
    () => TBM.messages.getAttachmentFile({ messageId: "m1", partName: "9" }),
    (e: any) => e.code === "BAD_REQUEST",
  );
  await assert.rejects(
    () => TBM.messages.getAttachmentFile({ messageId: "m3", partName: "1" }),
    (e: any) => e.code === "INTERNAL",
  );
});

test("getAttachmentFile: 超过 50MB 报 ATTACHMENT_TOO_LARGE 且不入缓存", async () => {
  // 只造 51MB 的视图，不真的占 51MB：size 由 length 决定，必须真分配才能骗过 length 检查，
  // 所以这里用 51MB 一次性分配（测试机内存足够），验证的是「超限不缓存」这条语义。
  const big = new Uint8Array(51 * 1024 * 1024);
  const TBM = loadExtension(attachmentMessenger({ "m1|1": big }));
  await assert.rejects(
    () => TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1" }),
    (e: any) => e.code === "ATTACHMENT_TOO_LARGE",
  );
  assert.equal(TBM.attachmentCache.size, 0, "超限附件不能留在缓存里");
});

// ---------- 缓存上限与淘汰 ----------

test("缓存条目上限：最多 3 个，第 4 个把最久未用的挤出去（LRU）", async () => {
  const TBM = loadExtension(
    attachmentMessenger({
      "m1|1": bytes(10, 1),
      "m2|1": bytes(10, 2),
      "m3|1": bytes(10, 3),
      "m4|1": bytes(10, 4),
    }),
  );
  for (const m of ["m1", "m2", "m3"]) await TBM.messages.getAttachmentFile({ messageId: m, partName: "1" });
  // 访问 m1，把它顶成最近使用 → 被淘汰的应该是 m2
  await TBM.handlers["attachment.chunk"]({ messageId: "m1", partName: "1", index: 0 });
  await TBM.messages.getAttachmentFile({ messageId: "m4", partName: "1" });

  assert.equal(TBM.attachmentCache.size, 3);
  // 顺序即 LRU 顺序：m1 被 chunk 访问过（顶到末尾），淘汰的是 m2
  assert.deepEqual([...TBM.attachmentCache.keys()], ["m3|1", "m1|1", "m4|1"]);
  await assert.rejects(
    () => TBM.handlers["attachment.chunk"]({ messageId: "m2", partName: "1", index: 0 }),
    (e: any) => e.code === "BAD_REQUEST",
  );
});

test("缓存总字节上限：超了从最旧的开始丢，不会两个大附件同时驻留", async () => {
  const TBM = loadExtension(
    attachmentMessenger({
      "m1|1": bytes(30, 1),
      "m2|1": bytes(30, 2),
      "m3|1": bytes(30, 3),
    }),
  );
  // 把上限压到 70 字节，方便验证「按字节淘汰」而不是只看条目数
  TBM.ATTACHMENT_CACHE_MAX_BYTES = 70;

  await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1" });
  await TBM.messages.getAttachmentFile({ messageId: "m2", partName: "1" });
  assert.equal(TBM.attachmentCache.size, 2, "60 字节还在上限内");

  await TBM.messages.getAttachmentFile({ messageId: "m3", partName: "1" });
  assert.equal(TBM.attachmentCache.size, 2, "90 字节超上限，必须淘汰到 60 字节");
  assert.deepEqual([...TBM.attachmentCache.keys()], ["m2|1", "m3|1"]);
  assert.equal(TBM.attachmentCacheStats().bytes, 60);
});

test("缓存统计与重复 getAttachmentFile 不重复计数", async () => {
  const TBM = loadExtension(attachmentMessenger({ "m1|1": bytes(100) }));
  await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1" });
  await TBM.messages.getAttachmentFile({ messageId: "m1", partName: "1" });
  assert.equal(TBM.attachmentCache.size, 1);
  assert.deepEqual({ ...TBM.attachmentCacheStats() }, { entries: 1, bytes: 100 });
});
