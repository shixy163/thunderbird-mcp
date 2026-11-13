import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWriteTools, shapeSavedDraft } from "../src/tools/write.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 跨层契约护栏（Task 8 修复轮）。
 *
 * 为什么需要这个文件：`src/tools/write.ts`（宿主）与 `extension/adapters/messages.js`（数据源）
 * 曾各自绿着、却对不上——扩展回拍平的 `{id, folderPath}`，宿主读嵌套的 `msg.folder.path`，
 * 于是 `draft_folder_path` 在生产路径上**恒为 null**。两层单测都自洽，谁都发现不了。
 *
 * 这里不复制夹具：直接把**真实扩展文件**用 node:vm 跑起来，拿真实 DTO 喂给宿主的
 * `shapeSavedDraft`。任何一侧改了字段名，这个文件必红。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

const DRAFT_DTO = {
  mode: "draft",
  messages: [{ id: "d1", folder: { path: "/Drafts", accountId: "acc-1" } }],
};

/** 加载真实扩展代码（假 messenger），返回 TBM 与其记录到的 messenger 调用。 */
function loadExtension(overrides: Record<string, (...args: any[]) => any> = {}): {
  TBM: any;
  calls: Array<[string, any[]]>;
} {
  const calls: Array<[string, any[]]> = [];
  const record = (name: string, ret: (args: any[]) => any) =>
    async (...args: any[]) => {
      calls.push([name, args]);
      const custom = overrides[name];
      return custom ? custom(...args) : ret(args);
    };

  const messenger = {
    messages: {
      saveMessage: record("saveMessage", () => DRAFT_DTO),
      update: record("update", () => undefined),
      move: record("move", () => undefined),
      delete: record("delete", () => undefined),
      tags: { list: async () => [] },
    },
  };

  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return { TBM: sandbox.TBM, calls };
}

/** vm 里创建的对象原型来自另一个 realm，deepEqual 前先归一化成纯 JSON。 */
function plain(v: any) {
  return JSON.parse(JSON.stringify(v));
}

/** 真实扩展 `messages.saveMessage` 的 DTO。 */
async function realSavedDraft(): Promise<any> {
  const { TBM } = loadExtension();
  const res = TBM.dispatch({
    t: "req",
    id: "r1",
    op: "messages.saveMessage",
    args: { details: { to: [], cc: [], bcc: [], subject: "s", plainTextBody: "hi", isPlainText: true } },
  });
  const resolved = await res;
  assert.equal(resolved.ok, true, `扩展侧 saveMessage 失败：${JSON.stringify(plain(resolved))}`);
  return plain(resolved.data);
}

// ---------- 1. 真实 DTO → shapeSavedDraft（finding 1 的回归测试） ----------

test("跨层：扩展真实 saveMessage DTO 里的 folderPath 必须变成 draft_folder_path", async () => {
  const dto = await realSavedDraft();
  // 先把数据源的形状钉住：扩展回的是拍平的 folderPath，不是 TB 原始的 folder 对象。
  // 若扩展改成嵌套，这条会红——那时必须先决定「谁是数据源」，再同步宿主。
  assert.deepEqual(Object.keys(dto.messages[0]).sort(), ["folderPath", "id"]);

  const out = shapeSavedDraft(dto);
  assert.equal(out.draft_folder_path, "/Drafts", "字段名错位时这里会是 null（历史上就是 null）");
  assert.equal(out.message_id, "d1");
  assert.equal(out.saved, 1);
  assert.deepEqual((out as any).messages[0].folder_path, "/Drafts");
  assert.equal("note" in out, false, "拿到路径就不该再带「不知道存哪」的 note");
});

test("跨层：扩展回 messages: [] 时宿主不编路径，且带 note", async () => {
  const { TBM } = loadExtension({ saveMessage: () => ({ mode: "draft", messages: [] }) });
  const res = plain(await TBM.dispatch({ t: "req", id: "r1", op: "messages.saveMessage", args: { details: { subject: "s", plainTextBody: "x", isPlainText: true } } }));
  const out = shapeSavedDraft(res.data);
  assert.equal(out.draft_folder_path, null);
  assert.match(String((out as any).note), /草稿/);
});

// ---------- 2. 工具 → 扩展全链路（含宿主下发的参数能被扩展接受） ----------

test("跨层：create_draft 工具经扩展真实 saveMessage 后回 draft_folder_path", async () => {
  const { TBM } = loadExtension();
  const rpc = {
    request: async (op: string, args: any) => {
      const res = await TBM.dispatch({ t: "req", id: "x", op, args });
      if (!res.ok) throw new BridgeError(res.code, res.message);
      return res.data;
    },
  };
  const tools: Array<{ name: string; handler: (args: any) => Promise<any> }> = [];
  const mcp = {
    registerTool: (name: string, _config: any, handler: (args: any) => Promise<any>) => {
      tools.push({ name, handler });
      return {};
    },
  } as unknown as McpServer;

  registerWriteTools(mcp, rpc as any);
  const create = tools.find((t) => t.name === "create_draft");
  assert.ok(create);

  const r = await create!.handler({ to: ["a@b.c"], subject: "跨层探针", body_text: "hi" });
  const b = JSON.parse(r.content[0].text);
  assert.equal(b.ok, true, `全链路失败：${JSON.stringify(b)}`);
  assert.equal(b.draft_folder_path, "/Drafts");
  assert.equal(b.message_id, "d1");
});

// ---------- 3. 前向兼容兜底 ----------

test("shapeSavedDraft：扩展若改回嵌套 folder.path，宿主仍能读出路径（兜底不丢）", () => {
  const out = shapeSavedDraft({ mode: "draft", messages: [{ id: "d9", folder: { path: "/Drafts2" } }] });
  assert.equal(out.draft_folder_path, "/Drafts2");
});

test("shapeSavedDraft：有 messages 但没有 folderPath/folder 时必须带 note（不让 null 被当成失败）", () => {
  const out = shapeSavedDraft({ mode: "draft", messages: [{ id: "d1" }] });
  assert.equal(out.saved, 1);
  assert.equal(out.draft_folder_path, null);
  assert.match(String((out as any).note), /草稿箱/);
});
