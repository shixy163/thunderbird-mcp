import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CHUNK_SIZE, MAX_ATTACHMENT_BYTES, collectAttachment } from "../src/util/chunk.ts";
import { invokeGetAttachment, registerAttachmentTool, safeFileName, MAX_FILE_NAME_CHARS } from "../src/tools/attachment.ts";
import { registerAllTools } from "../src/tools/index.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 附件分块接收 + 落盘护栏。
 * 全部建立在假 rpc 上：不碰 Thunderbird，但把「分块拼回、长度自洽、上限、落盘命名」都锁死。
 */

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

type Call = [op: string, args: any, timeoutMs?: number];

function chunkedRpc(buf: Buffer, chunkSize: number = 100_000) {
  const calls: Call[] = [];
  const totalChunks = buf.length === 0 ? 0 : Math.ceil(buf.length / chunkSize);
  return {
    calls,
    request: async (op: string, args: any, timeoutMs?: number) => {
      calls.push([op, args, timeoutMs]);
      if (op === "messages.getAttachmentFile") return { size: buf.length, chunkSize, totalChunks };
      if (op === "attachment.chunk") {
        const index = args.index as number;
        const start = index * chunkSize;
        return { index, base64: buf.subarray(start, Math.min(start + chunkSize, buf.length)).toString("base64") };
      }
      throw new Error(`测试未预期的 op: ${op}`);
    },
  };
}

function metaOnlyRpc(meta: unknown, chunkReply: (i: number) => any = () => ({ base64: "" })) {
  const calls: Call[] = [];
  return {
    calls,
    request: async (op: string, args: any, timeoutMs?: number) => {
      calls.push([op, args, timeoutMs]);
      if (op === "messages.getAttachmentFile") return meta;
      if (op === "attachment.chunk") return chunkReply(args.index as number);
      throw new Error(`测试未预期的 op: ${op}`);
    },
  };
}

// ---------- collectAttachment ----------

test("多块 base64 拼回原始字节并校验 sha256", async () => {
  const buf = crypto.randomBytes(300_000);
  const rpc = chunkedRpc(buf);
  const res = await collectAttachment(rpc as any, { messageId: "m", partName: "1.2" });
  assert.equal(res.bytes.length, buf.length);
  assert.deepEqual(res.bytes, buf);
  assert.equal(res.sha256, sha(buf));
  // 先要元信息，再按 index 顺序逐块取（顺序错就会拼出垃圾字节）
  assert.deepEqual(
    rpc.calls.map((c) => c[0]),
    ["messages.getAttachmentFile", "attachment.chunk", "attachment.chunk", "attachment.chunk"],
  );
  assert.deepEqual(
    rpc.calls.slice(1).map((c) => (c[1] as any).index),
    [0, 1, 2],
  );
  // 元信息请求必须带定位信息
  assert.deepEqual(rpc.calls[0][1], { messageId: "m", partName: "1.2" });
});

test("空附件：0 块、不请求 chunk、sha256 为空串哈希", async () => {
  const rpc = metaOnlyRpc({ size: 0, chunkSize: CHUNK_SIZE, totalChunks: 0 });
  const res = await collectAttachment(rpc as any, { messageId: "m", partName: "1" });
  assert.equal(res.bytes.length, 0);
  assert.equal(res.sha256, sha(Buffer.alloc(0)));
  assert.deepEqual(
    rpc.calls.map((c) => c[0]),
    ["messages.getAttachmentFile"],
  );
});

test("超过 50MB 抛 ATTACHMENT_TOO_LARGE，且一块都不取", async () => {
  const rpc = metaOnlyRpc({
    size: 60 * 1024 * 1024,
    chunkSize: CHUNK_SIZE,
    totalChunks: Math.ceil((60 * 1024 * 1024) / CHUNK_SIZE),
  });
  await assert.rejects(
    () => collectAttachment(rpc as any, { messageId: "m", partName: "1.2" }),
    (e: any) => e instanceof BridgeError && e.code === "ATTACHMENT_TOO_LARGE",
  );
  assert.equal(rpc.calls.length, 1, "超限判定必须在取第一块之前");
});

test("恰好 50MB 不算超限（边界不误伤）", async () => {
  const rpc = metaOnlyRpc(
    { size: MAX_ATTACHMENT_BYTES, chunkSize: CHUNK_SIZE, totalChunks: MAX_ATTACHMENT_BYTES / CHUNK_SIZE },
    () => {
      const e: any = new Error("已进入取块阶段");
      e.code = "TEST_PROGRESS";
      throw e;
    },
  );
  // 能走到取块就证明 50MB 通过了上限判定；用「进入下一阶段」的错误做区别，
  // 不依赖长度校验（否则这个边界用例会被其它缺陷遮住）
  await assert.rejects(
    () => collectAttachment(rpc as any, { messageId: "m", partName: "1.2" }),
    (e: any) => e.message === "已进入取块阶段",
  );
  assert.equal(rpc.calls.filter((c) => c[0] === "attachment.chunk").length, 1);
});

test("分块信息自相矛盾时报 INTERNAL，不进入死循环", async () => {
  const bad = [
    { size: 1000, chunkSize: CHUNK_SIZE, totalChunks: 999_999 }, // totalChunks 与 size 对不上
    { size: 1000, chunkSize: 0, totalChunks: 1 }, // chunkSize 为 0（除零/无限循环）
    { size: 1000, chunkSize: CHUNK_SIZE * 4, totalChunks: 1 }, // 单块 base64 会超过 900KB 帧上限
    { size: -1, chunkSize: CHUNK_SIZE, totalChunks: 0 },
    { size: "1000", chunkSize: CHUNK_SIZE, totalChunks: 1 },
    null,
  ];
  for (const meta of bad) {
    const rpc = metaOnlyRpc(meta);
    await assert.rejects(
      () => collectAttachment(rpc as any, { messageId: "m", partName: "1.2" }),
      (e: any) => e.code === "INTERNAL",
      `未拦住非法元信息: ${JSON.stringify(meta)}`,
    );
    // 唯一允许发起 chunk 请求的场景是「末块长度不足」，这里一条都不该发（非法元信息在取块前就该拦下）
    assert.equal(
      rpc.calls.filter((c) => c[0] === "attachment.chunk").length,
      0,
      `非法元信息 ${JSON.stringify(meta)} 仍发起了 chunk 请求`,
    );
  }
});

test("实收字节数与 size 不一致报 INTERNAL（不把半截文件当成功）", async () => {
  const rpc = metaOnlyRpc({ size: 10, chunkSize: 10, totalChunks: 1 }, () => ({ index: 0, base64: Buffer.from("12345").toString("base64") }));
  await assert.rejects(
    () => collectAttachment(rpc as any, { messageId: "m", partName: "1" }),
    (e: any) => e.code === "INTERNAL",
  );
});

test("扩展多给了字节（超出 size）立刻报 INTERNAL，不无限累积内存", async () => {
  const rpc = metaOnlyRpc({ size: 4, chunkSize: 8, totalChunks: 1 }, () => ({
    index: 0,
    base64: Buffer.alloc(64, 1).toString("base64"),
  }));
  await assert.rejects(
    () => collectAttachment(rpc as any, { messageId: "m", partName: "1" }),
    (e: any) => e.code === "INTERNAL",
  );
});

test("chunk 回包没有 base64 字符串时报 INTERNAL", async () => {
  const rpc = metaOnlyRpc({ size: 4, chunkSize: 4, totalChunks: 1 }, () => ({ index: 0 }));
  await assert.rejects(
    () => collectAttachment(rpc as any, { messageId: "m", partName: "1" }),
    (e: any) => e.code === "INTERNAL",
  );
});

// ---------- safeFileName ----------

test("文件名清洗：路径分隔符/非法字符/回到上级都被处理掉", () => {
  assert.equal(safeFileName("报表.xlsx"), "报表.xlsx");
  assert.equal(safeFileName("a/b/c.txt"), "a_b_c.txt");
  assert.equal(safeFileName("C:\\Windows\\evil.exe"), "C__Windows_evil.exe");
  assert.equal(safeFileName('a:b*c?d"e<f>g|h.txt'), "a_b_c_d_e_f_g_h.txt");
  // 落到目录外的最短路径：".." / "." / 空
  assert.equal(safeFileName(".."), "attachment.bin");
  assert.equal(safeFileName("."), "attachment.bin");
  assert.equal(safeFileName(""), "attachment.bin");
  assert.equal(safeFileName("   "), "attachment.bin");
  // ../../etc/passwd 里的分隔符已被替换，拼在目录下不会再跳出
  assert.equal(safeFileName("../../etc/passwd"), ".._.._etc_passwd");
  assert.equal(path.isAbsolute(safeFileName("../../etc/passwd")), false);
  // Windows 不能以点或空格结尾
  assert.equal(safeFileName("v1.2 "), "v1.2");
  assert.equal(safeFileName("a."), "a");
});

test("文件名清洗：bidi 控制字符被剥掉（防反向伪装名）", () => {
  // `resume\u202Ecod.exe` 在资源管理器里会显示成伪造的 `resumeexe.doc` 之类，
  // 用户双击的是一个看起来无害、实际是 exe 的文件。这批码点要直接剥离，
  // 而不是走「非法字符→_」（保留下划线反而留下伪装位置）。
  assert.equal(safeFileName("resume\u202Ecod.exe"), "resumecod.exe");
  // U+202A–U+202E（LRE/RLE/PDF/LRO/RLO）与 U+2066–U+2069（LRI/RLI/FSI/PDI）
  assert.equal(safeFileName("\u202A\u2066a\u2069\u202C.bin"), "a.bin");
  // U+200E/U+200F（LRM/RLM）
  assert.equal(safeFileName("a\u200Fb\u200Ec.txt"), "abc.txt");
  // 剥完只剩空串 → 回退默认名，不能落一个空文件名
  assert.equal(safeFileName("\u202E"), "attachment.bin");
});

test("文件名清洗：截断后再 trim 尾随空格/点（Windows 会忽略它们，导致同名冲突）", () => {
  // 无扩展名且第 120 个字符恰好是空格：截断自身造出一个尾随空格，
  // 落盘后 Windows 存成 119 字符的名字，下次同名判定就会与预期名字错位。
  const cut = safeFileName(`${'a'.repeat(MAX_FILE_NAME_CHARS - 1)} ${'b'.repeat(40)}`);
  assert.equal(cut, "a".repeat(MAX_FILE_NAME_CHARS - 1));
  assert.ok(!/[. ]$/.test(cut), `截断后仍以点/空格结尾: ${JSON.stringify(cut)}`);
  // 长名（带扩展名）截断后也不能以点结尾，且扩展名还得在
  const withExt = safeFileName(`${'a'.repeat(200)}.pdf`);
  assert.ok(!/[. ]$/.test(withExt), `截断后仍以点/空格结尾: ${JSON.stringify(withExt)}`);
  assert.ok(withExt.endsWith(".pdf"));
});

test("文件名清洗：Windows 保留设备名加前缀，长名截断但保留扩展名", () => {
  assert.equal(safeFileName("CON"), "_CON");
  assert.equal(safeFileName("nul.txt"), "_nul.txt");
  assert.equal(safeFileName("com1"), "_com1");
  // CONSOLE 不是保留名，不能被误伤
  assert.equal(safeFileName("CONSOLE.txt"), "CONSOLE.txt");

  const long = `${"a".repeat(400)}.pdf`;
  const out = safeFileName(long);
  assert.ok(out.length <= 120, `未限长: ${out.length}`);
  assert.ok(out.endsWith(".pdf"), "截断后丢了扩展名");
});

// ---------- invokeGetAttachment（落盘） ----------

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tbm-att-"));
}

test("落盘：文件内容、大小、sha256 三者一致", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const buf = crypto.randomBytes(250_000);
  const res = await invokeGetAttachment(
    chunkedRpc(buf) as any,
    { id: "m1", part_name: "1.2", file_name: "报表.xlsx" },
    { allowedRoots: [root] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.saved_path, path.join(root, "报表.xlsx"));
  assert.equal(res.file_name, "报表.xlsx");
  assert.equal(res.size, buf.length);
  assert.equal(res.sha256, sha(buf));
  const onDisk = fs.readFileSync(res.saved_path);
  assert.deepEqual(onDisk, buf);
  assert.equal(sha(onDisk), res.sha256, "返回的 sha256 必须等于磁盘上的文件哈希");
});

test("落盘：save_dir 相对子目录会被创建", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const res = await invokeGetAttachment(
    chunkedRpc(Buffer.from("hi")) as any,
    { id: "m1", part_name: "1", save_dir: "发票/2026", file_name: "a.txt" },
    { allowedRoots: [root] },
  );
  assert.equal(res.saved_path, path.join(root, "发票", "2026", "a.txt"));
  assert.equal(fs.readFileSync(res.saved_path, "utf8"), "hi");
});

test("落盘：未传 file_name 时用 partName 生成默认名", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const res = await invokeGetAttachment(
    chunkedRpc(Buffer.from("z")) as any,
    { id: "m1", part_name: "2.1" },
    { allowedRoots: [root] },
  );
  assert.equal(res.file_name, "attachment-2.1.bin");
  assert.equal(res.saved_path, path.join(root, "attachment-2.1.bin"));
});

test("落盘：同名文件不覆盖，追加 -1/-2 且原文件不变", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "a.txt"), "original");
  const first = await invokeGetAttachment(
    chunkedRpc(Buffer.from("one")) as any,
    { id: "m1", part_name: "1", file_name: "a.txt" },
    { allowedRoots: [root] },
  );
  const second = await invokeGetAttachment(
    chunkedRpc(Buffer.from("two")) as any,
    { id: "m2", part_name: "1", file_name: "a.txt" },
    { allowedRoots: [root] },
  );
  assert.equal(first.saved_path, path.join(root, "a-1.txt"));
  assert.equal(second.saved_path, path.join(root, "a-2.txt"));
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "original", "原文件被覆盖了");
  assert.equal(fs.readFileSync(first.saved_path, "utf8"), "one");
});

test("落盘：file_name 传 .. 或路径穿越都留在目录内", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const up = await invokeGetAttachment(
    chunkedRpc(Buffer.from("x")) as any,
    { id: "m1", part_name: "1", file_name: ".." },
    { allowedRoots: [root] },
  );
  assert.equal(path.dirname(up.saved_path), root);
  assert.equal(up.file_name, "attachment.bin");

  const trav = await invokeGetAttachment(
    chunkedRpc(Buffer.from("y")) as any,
    { id: "m1", part_name: "1", file_name: "../../evil.txt" },
    { allowedRoots: [root] },
  );
  assert.equal(path.dirname(trav.saved_path), root);
  assert.equal(fs.existsSync(path.join(root, "..", "evil.txt")), false);
});

test("落盘：save_dir 绝对路径 / .. 穿越一律 BAD_REQUEST（且不取附件字节）", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const save_dir of ["C:\\Windows", "/etc", "../outside", "a/../../b"]) {
    const rpc = chunkedRpc(Buffer.from("x"));
    await assert.rejects(
      () => invokeGetAttachment(rpc as any, { id: "m1", part_name: "1", save_dir }, { allowedRoots: [root] }),
      (e: any) => e instanceof BridgeError && e.code === "BAD_REQUEST",
      `未拦住 save_dir: ${save_dir}`,
    );
    assert.equal(rpc.calls.length, 0, `save_dir 校验应在取附件之前（${save_dir}）`);
  }
});

test("落盘：缺 id 或 part_name 报 BAD_REQUEST", async () => {
  const rpc = chunkedRpc(Buffer.from("x"));
  await assert.rejects(
    () => invokeGetAttachment(rpc as any, { id: "", part_name: "1" }),
    (e: any) => e.code === "BAD_REQUEST",
  );
  await assert.rejects(
    () => invokeGetAttachment(rpc as any, { id: "m1", part_name: "  " }),
    (e: any) => e.code === "BAD_REQUEST",
  );
});

test("落盘：超限把 ATTACHMENT_TOO_LARGE 原样抛出，不产生空文件", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rpc = metaOnlyRpc({ size: 60 * 1024 * 1024, chunkSize: CHUNK_SIZE, totalChunks: 240 });
  await assert.rejects(
    () => invokeGetAttachment(rpc as any, { id: "m1", part_name: "1", file_name: "big.bin" }, { allowedRoots: [root] }),
    (e: any) => e.code === "ATTACHMENT_TOO_LARGE",
  );
  assert.equal(fs.existsSync(path.join(root, "big.bin")), false);
});

// ---------- 工具注册与回包 ----------

function fakeMcp() {
  const tools: Array<{ name: string; config: any; handler: (args: any) => Promise<any> }> = [];
  const mcp = {
    registerTool: (name: string, config: any, handler: (args: any) => Promise<any>) => {
      tools.push({ name, config, handler });
      return {};
    },
  };
  return { tools, mcp: mcp as unknown as McpServer };
}

test("registerAttachmentTool 注册 get_attachment，回包是 JSON 且带 saved_path/size/sha256", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { tools, mcp } = fakeMcp();
  registerAttachmentTool(mcp, chunkedRpc(Buffer.from("hello")) as any, { allowedRoots: [root] });
  assert.deepEqual(
    tools.map((x) => x.name),
    ["get_attachment"],
  );
  const tool = tools[0];
  assert.ok(tool.config.description, "缺少 description");
  assert.ok(tool.config.inputSchema.id, "缺少 id 入参");
  assert.ok(tool.config.inputSchema.part_name, "缺少 part_name 入参");

  const r = await tool.handler({ id: "m1", part_name: "1", file_name: "a.txt" });
  assert.equal(r.isError, undefined);
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.saved_path, path.join(root, "a.txt"));
  assert.equal(body.size, 5);
  assert.equal(body.sha256, sha(Buffer.from("hello")));
});

test("get_attachment 把失败翻译成结构化错误（不抛给 MCP 传输层）", async (t) => {
  const root = tmpRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { tools, mcp } = fakeMcp();
  const rpc = {
    request: async (op: string) => {
      if (op === "messages.getAttachmentFile") {
        throw new BridgeError("MESSAGE_NOT_FOUND", "邮件不存在: m1");
      }
      throw new Error("不应到这里");
    },
  };
  registerAttachmentTool(mcp, rpc as any, { allowedRoots: [root] });
  const r = await tools[0].handler({ id: "m1", part_name: "1" });
  assert.equal(r.isError, true);
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.code, "MESSAGE_NOT_FOUND");
});

test("registerAllTools 里读/附件工具的顺序稳定（完整集合由 negative.test.ts 管）", () => {
  const { tools, mcp } = fakeMcp();
  registerAllTools(mcp, chunkedRpc(Buffer.from("")) as any);
  // 只钉前 5 个：写工具的完整集合断言在 tests/negative.test.ts，两处都写全量会各漂各的
  assert.deepEqual(
    tools.map((x) => x.name).slice(0, 5),
    ["list_folders", "search_messages", "get_message", "get_attachment", "search_addressbook"],
  );
});
