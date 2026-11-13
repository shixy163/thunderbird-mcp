import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../src/tools/index.ts";
import { invokeGetMessage, shapeSearchResult } from "../src/tools/read.ts";
import { shapeSavedDraft, validateIds } from "../src/tools/write.ts";
import { invokeGetAttachment } from "../src/tools/attachment.ts";
import { asMessageId, getMessageSchema, messageIdSchema, writeIdsSchema } from "../src/tools/schemas.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 邮件 id 类型契约护栏（真机验收缺陷回归）。
 *
 * 现场证据（TB 159 真机）：
 *   `search_messages` 回的 `messages[0].id === 1`（typeof "number"），
 *   紧接着 `tools/call get_message {id: 1}` 被 MCP SDK 以 -32602 拒掉：
 *   "expected string, received number at id"。
 *
 * 根因不是「模型传错」，而是**我们把 id 的类型钉成了 string**：真实类型由 Thunderbird 决定。
 * 所以本文件同时钉三件事：
 *   1) schema 层：number / string 都必须通过校验（否则又退化成 -32602）；
 *   2) 跨层：扩展必须把 number **原样**喂给 `messenger.messages.*`（不许 String() 化）；
 *   3) 输出闭环：TB 回 number，工具输出就是 number —— 拿到的 id 原样回传即可用。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

type Call = [string, any[]];

/** 加载真实扩展代码（node:vm + 假 messenger），记录每次 messenger 调用。 */
function loadExtension(messenger: any): { TBM: any; calls: Call[] } {
  const calls: Call[] = [];
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return { TBM: sandbox.TBM, calls };
}

/** 记录型假 messenger：所有方法都回固定值，并记录收到的参数。 */
function recordingMessenger(calls: Call[], overrides: Record<string, any> = {}) {
  const header = (id: any) => ({
    id,
    subject: "s",
    author: "a <a@b.c>",
    date: new Date("2026-01-01T00:00:00Z"),
    folder: { path: "/INBOX", accountId: "acc" },
    tags: [],
  });
  const record = (name: string, ret: (args: any[]) => any) =>
    async (...args: any[]) => {
      calls.push([name, args]);
      return overrides[name] ? overrides[name](...args) : ret(args);
    };
  return {
    messages: {
      get: record("get", (args) => header(args[0])),
      getFull: record("getFull", () => ({ contentType: "text/plain", body: "hi" })),
      getAttachmentFile: record("getAttachmentFile", () => ({
        size: 1,
        arrayBuffer: async () => new Uint8Array([7]).buffer,
      })),
      update: record("update", () => undefined),
      move: record("move", () => undefined),
      delete: record("delete", () => undefined),
      saveMessage: record("saveMessage", () => ({ mode: "draft", messages: [] })),
      tags: { list: async () => [] },
    },
  };
}

// ---------- 1. schema 层：number / string 都要通过 ----------

function schemaOf(tools: Array<{ name: string; config: any }>, name: string) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `没有注册工具 ${name}`);
  return z.object(tool.config.inputSchema);
}

function registeredTools() {
  const tools: Array<{ name: string; config: any }> = [];
  const mcp = {
    registerTool: (name: string, config: any) => {
      tools.push({ name, config });
      return {};
    },
  };
  const rpc = { request: async () => ({}) };
  registerAllTools(mcp as unknown as McpServer, rpc as any);
  return tools;
}

test("schema：messageIdSchema 接受 number 与 string（真机 id 是 number）", () => {
  assert.equal(messageIdSchema.parse(1), 1);
  assert.equal(messageIdSchema.parse("1"), "1");
  // 不做类型转换：parse 必须原样返回，否则「number 进 string 出」又会打到 TB 的未验证路径
  assert.equal(typeof messageIdSchema.parse(1), "number");
});

test("schema：get_message 接受 id: 1（number）与 id: \"1\"（string），都不报校验错", () => {
  const obj = z.object(getMessageSchema);
  assert.equal(obj.parse({ id: 1 }).id, 1);
  assert.equal(obj.parse({ id: "1" }).id, "1");
  // 走真实注册表再验一次：MCP SDK 校验的就是这个 inputSchema
  const getMessage = schemaOf(registeredTools(), "get_message");
  assert.equal(getMessage.parse({ id: 1 }).id, 1);
  assert.equal(getMessage.parse({ id: "1" }).id, "1");
});

test("schema：get_attachment 接受 number id（同一条闭环：搜到 → 读附件）", () => {
  const getAttachment = schemaOf(registeredTools(), "get_attachment");
  assert.equal(getAttachment.parse({ id: 1, part_name: "1.2" }).id, 1);
});

test("schema：mark_read / set_tags / move_message / delete_message 的 ids 接受 number", () => {
  const tools = registeredTools();
  const cases: Array<[string, Record<string, unknown>]> = [
    ["mark_read", { read: true }],
    ["set_tags", { tags: ["important"] }],
    ["move_message", { to_folder: "归档" }],
    ["delete_message", {}],
  ];
  for (const [name, extra] of cases) {
    const parse = schemaOf(tools, name);
    assert.deepEqual(parse.parse({ ids: [1, "2"], ...extra }).ids, [1, "2"], `${name} 拒了 number id`);
  }
  // 直接验 schema 定义本身：任何写法改动都会在这里暴露
  assert.deepEqual(z.object(writeIdsSchema).parse({ ids: [7] }).ids, [7]);
});

test("asMessageId：只校验不转换，空值/非有限数字一律判非法", () => {
  assert.equal(asMessageId(1), 1);
  assert.equal(asMessageId(" 1 "), "1", "字符串 id 只 trim，不改类型");
  assert.equal(asMessageId(0), 0, "0 是合法 id，不能按 falsy 判空");
  for (const bad of ["", "   ", null, undefined, true, {}, [], NaN, Infinity]) {
    assert.equal(asMessageId(bad), null, `${String(bad)} 应判非法`);
  }
});

// ---------- 2. 跨层：扩展必须原样透传 id ----------

test("跨层：getFull 收到的 messageId 与传入同类型同值（number 进 → number 出，不被 String 化）", async () => {
  const calls: Call[] = [];
  const { TBM } = loadExtension(recordingMessenger(calls));
  const dto = await TBM.messages.getFull({ messageId: 1 });

  const get = calls.find(([n]) => n === "get");
  const getFull = calls.find(([n]) => n === "getFull");
  assert.ok(get && getFull, `应分别调用 get 与 getFull: ${JSON.stringify(calls)}`);
  assert.equal(get![1][0], 1);
  assert.equal(typeof get![1][0], "number", "messages.get 收到的是 string，说明某处做了 String()");
  assert.equal(getFull![1][0], 1);
  assert.equal(typeof getFull![1][0], "number", "messages.getFull 收到的是 string，说明某处做了 String()");
  assert.equal(dto.id, 1);
  assert.equal(typeof dto.id, "number", "DTO 的 id 必须是 TB 原生类型");
});

test("跨层：string id 仍按 string 透传（不能反过来 Number 化）", async () => {
  const calls: Call[] = [];
  const { TBM } = loadExtension(recordingMessenger(calls));
  await TBM.messages.getFull({ messageId: "42" });
  const getFull = calls.find(([n]) => n === "getFull");
  assert.equal(getFull![1][0], "42");
  assert.equal(typeof getFull![1][0], "string");
});

test("跨层：getAttachmentFile / attachment.chunk 的 messageId 原样透传（number 保持 number）", async () => {
  const calls: Call[] = [];
  const { TBM } = loadExtension(recordingMessenger(calls));
  await TBM.messages.getAttachmentFile({ messageId: 1, partName: "1.2" });
  const meta = calls.find(([n]) => n === "getAttachmentFile");
  assert.equal(meta![1][0], 1);
  assert.equal(typeof meta![1][0], "number");

  // 同一 id 必须能命中同一缓存条目（number 不能被拼成另一种 key）
  const chunk = await TBM.handlers["attachment.chunk"]({ messageId: 1, partName: "1.2", index: 0 });
  assert.equal(chunk.index, 0);
});

test("跨层：update / move / delete 的 id 原样透传（number 保持 number，数组逐项不转）", async () => {
  const calls: Call[] = [];
  const { TBM } = loadExtension(recordingMessenger(calls));

  await TBM.messages.update({ messageId: 1, newProperties: { read: true } });
  const update = calls.find(([n]) => n === "update");
  assert.equal(update![1][0], 1);
  assert.equal(typeof update![1][0], "number");

  await TBM.messages.move({ messageIds: [1, "2"], folderId: "f-1" });
  const move = calls.find(([n]) => n === "move");
  assert.deepEqual(move![1][0], [1, "2"]);

  await TBM.messages.remove({ messageIds: [1, "2"] });
  const del = calls.find(([n]) => n === "delete");
  assert.deepEqual(del![1][0], [1, "2"]);
});

test("跨层：扩展侧仍拦住空 id（number 化不等于放宽校验）", async () => {
  const { TBM } = loadExtension(recordingMessenger([]));
  for (const bad of [undefined, "", "   ", null, {}, NaN]) {
    await assert.rejects(
      () => TBM.messages.getFull({ messageId: bad }),
      (e: any) => e.code === "BAD_REQUEST",
      `未拦住 messageId=${String(bad)}`,
    );
  }
});

// ---------- 3. 输出闭环：TB 回什么类型就输出什么类型 ----------

test("输出闭环：get_message 拿到 {id: 1} → 输出 id === 1（不转字符串）", async () => {
  const rpc = {
    calls: [] as Call[],
    request: async (op: string, args: any) => {
      rpc.calls.push([op, args]);
      return { id: 1, subject: "s", contentType: "text/plain", body: "hi" };
    },
  };
  const out = await invokeGetMessage(rpc as any, { id: 1 });
  assert.equal(out.id, 1);
  assert.equal(typeof out.id, "number");
});

test("输出闭环：search_messages 的摘要 id 保持 TB 原生 number", () => {
  const out = shapeSearchResult([{ id: 1 }, { id: "2" }]);
  assert.equal(out.messages[0].id, 1);
  assert.equal(typeof out.messages[0].id, "number");
  assert.equal(out.messages[1].id, "2");
});

test("输出闭环：create_draft 的 message_id 保持 number（宿主 → 扩展两层都不转）", async () => {
  const { TBM } = loadExtension(
    recordingMessenger([], {
      saveMessage: () => ({ mode: "draft", messages: [{ id: 1, folder: { path: "/Drafts" } }] }),
    }),
  );
  const saved = await TBM.messages.saveMessage({
    details: { subject: "s", to: [], plainTextBody: "hi", isPlainText: true },
  });
  assert.equal(saved.messages[0].id, 1);
  assert.equal(typeof saved.messages[0].id, "number");

  // vm 跨 realm 的对象先归一化成纯 JSON 再交给宿主，模拟真实的帧序列化
  const shaped = shapeSavedDraft(JSON.parse(JSON.stringify(saved)));
  assert.equal(shaped.message_id, 1);
  assert.equal(typeof shaped.message_id, "number");
});

// ---------- 4. 宿主的 id 校验同样只校验不转换 ----------

test("validateIds：number 原样保留，string 只 trim（不互相转换）", () => {
  assert.deepEqual(validateIds([1, " 2 "]), [1, "2"]);
  assert.deepEqual(validateIds([0]), [0], "0 是合法 id");
  for (const bad of [[""], ["   "], [null], [{}], [NaN], "1", []]) {
    assert.throws(() => validateIds(bad), (e: any) => e.code === "BAD_REQUEST", `${JSON.stringify(bad)} 应被拒`);
  }
});

test("get_attachment 工具把 number id 原样发给扩展（不经 String）", async () => {
  const calls: Call[] = [];
  const rpc = {
    request: async (op: string, args: any) => {
      calls.push([op, args]);
      if (op === "messages.getAttachmentFile") return { size: 1, chunkSize: 262_144, totalChunks: 1 };
      if (op === "attachment.chunk") return { index: 0, base64: Buffer.from([7]).toString("base64") };
      throw new Error(`未预期 op: ${op}`);
    },
  };
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? ".", "tbmail-id-"));
  try {
    const out = await invokeGetAttachment(rpc as any, { id: 1, part_name: "1.2" }, { allowedRoots: [tmp] });
    assert.equal(out.ok, true);
    assert.deepEqual(calls[0][1], { messageId: 1, partName: "1.2" });
    assert.equal(typeof calls[0][1].messageId, "number");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("invokeGetMessage 的空 id 仍是 BAD_REQUEST（不能因为放宽 number 就漏掉）", async () => {
  const rpc = { request: async () => ({}) };
  await assert.rejects(
    () => invokeGetMessage(rpc as any, { id: "   " }),
    (e: unknown) => e instanceof BridgeError && e.code === "BAD_REQUEST",
  );
});
