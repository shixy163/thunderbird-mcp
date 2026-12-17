import test from "node:test";
import assert from "node:assert/strict";
import { FrameDecoder, encodeFrame } from "../src/protocol/frames.ts";
import { RpcClient, ALLOWED_OPS } from "../src/protocol/rpc.ts";
import { BridgeError, ERROR_CODES, isErrorCode } from "../src/protocol/errors.ts";
import {
  TOOL_NAMES,
  DEFAULT_SWITCHES,
  parseToolsSnapshot,
  ToolSwitches,
  loadSettings,
} from "../src/bridge/settings.ts";

const ALL_ON: Record<string, boolean> = Object.fromEntries(TOOL_NAMES.map((n) => [n, true]));
const ALL_OFF: Record<string, boolean> = Object.fromEntries(TOOL_NAMES.map((n) => [n, false]));

test("TOOL_NAMES 是固定的 11 个工具", () => {
  assert.deepEqual(TOOL_NAMES, [
    "search_messages",
    "get_message",
    "get_attachment",
    "list_folders",
    "search_addressbook",
    "create_draft",
    "move_message",
    "mark_read",
    "set_tags",
    "delete_message",
    "send_message",
  ]);
});

test("默认 10 开 1 关：只有 send_message 默认禁用", () => {
  for (const n of TOOL_NAMES) {
    assert.equal(DEFAULT_SWITCHES[n], n !== "send_message", n);
  }
});

test("parseToolsSnapshot 接受合法快照并忽略多余键", () => {
  const out = parseToolsSnapshot({ tools: { ...ALL_ON, extra: false } });
  assert.deepEqual(out, ALL_ON);
  assert.notEqual(out, undefined);
});

test("parseToolsSnapshot 拒绝形态非法的快照", () => {
  assert.equal(parseToolsSnapshot(undefined), null);
  assert.equal(parseToolsSnapshot(null), null);
  assert.equal(parseToolsSnapshot("x"), null);
  assert.equal(parseToolsSnapshot({ tools: null }), null);
  assert.equal(parseToolsSnapshot({ tools: [true] }), null);
  assert.equal(parseToolsSnapshot({ tools: { ...ALL_ON, search_messages: "true" } }), null);
  const missing: Record<string, boolean> = { ...ALL_ON };
  delete missing.send_message;
  assert.equal(parseToolsSnapshot({ tools: missing }), null);
});

test("ToolSwitches 未加载时全禁用（fail-closed）", () => {
  const s = new ToolSwitches();
  assert.equal(s.loaded, false);
  for (const n of TOOL_NAMES) assert.equal(s.isEnabled(n), false);
  assert.equal(s.isEnabled("no_such_tool"), false);
});

test("apply 合法快照后生效并触发 onChange；非法快照不改状态也不触发", () => {
  const s = new ToolSwitches();
  let calls = 0;
  const off = s.onChange(() => calls++);

  assert.deepEqual(s.apply({ tools: DEFAULT_SWITCHES }), { accepted: true, changed: true });
  assert.equal(s.loaded, true);
  assert.equal(s.isEnabled("search_messages"), true);
  assert.equal(s.isEnabled("send_message"), false);
  assert.equal(calls, 1);

  // 同样的快照再次应用：接受但不触发
  assert.deepEqual(s.apply({ tools: DEFAULT_SWITCHES }), { accepted: true, changed: false });
  assert.equal(calls, 1);

  // 非法：什么都不变
  assert.deepEqual(s.apply({ tools: { search_messages: false } }), { accepted: false, changed: false });
  assert.equal(s.isEnabled("search_messages"), true);
  assert.equal(calls, 1);

  s.apply({ tools: ALL_OFF });
  assert.equal(calls, 2);
  assert.equal(s.isEnabled("get_message"), false);

  off();
  s.apply({ tools: ALL_ON });
  assert.equal(calls, 2);
});

test("snapshot 返回的副本不因外部修改而变", () => {
  const s = new ToolSwitches();
  s.apply({ tools: ALL_ON });
  const snap = s.snapshot() as Record<string, boolean>;
  assert.equal(snap.search_messages, true);
  snap.search_messages = false;
  assert.equal(s.isEnabled("search_messages"), true);
});

test("TOOL_DISABLED 在错误码白名单内且不可重试", () => {
  assert.ok((ERROR_CODES as readonly string[]).includes("TOOL_DISABLED"));
  assert.equal(isErrorCode("TOOL_DISABLED"), true);
  assert.equal(new BridgeError("TOOL_DISABLED", "x").retryable, false);
});

test("ALLOWED_OPS 包含 settings.get 与 messages.sendMessage", () => {
  assert.equal(ALLOWED_OPS.has("settings.get"), true);
  assert.equal(ALLOWED_OPS.has("messages.sendMessage"), true);
});

test("notify 帧可编解码，RpcClient.feed 忽略它且不报错", () => {
  const f = { t: "notify" as const, event: "settings.changed", data: { tools: DEFAULT_SWITCHES } };
  const dec = new FrameDecoder();
  assert.deepEqual(dec.push(encodeFrame(f)), [f]);

  const rpc = new RpcClient(() => {});
  rpc.setConnected(true);
  assert.doesNotThrow(() => rpc.feed(f));
  assert.equal(rpc.pendingCount, 0);
});

function fakeRpc(responses: Array<{ ok: true; data: unknown } | { ok: false; code: string; message: string }>) {
  const ops: string[] = [];
  const rpc = {
    setConnected() {},
    feed() {},
    closeAll() {},
    get connected() {
      return true;
    },
    get pendingCount() {
      return 0;
    },
    request: async <T>(op: string, _args: unknown, _timeoutMs?: number): Promise<T> => {
      ops.push(op);
      const r = responses.shift();
      if (!r) throw new Error("unexpected extra request");
      if (r.ok) return r.data as T;
      throw new BridgeError(r.code as any, r.message);
    },
  };
  return { rpc: rpc as unknown as RpcClient, ops };
}

function captureLog() {
  const info: string[] = [];
  const warn: string[] = [];
  return {
    log: { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m), error() {} },
    info,
    warn,
  };
}

test("loadSettings 成功应用快照", async () => {
  const { rpc, ops } = fakeRpc([{ ok: true, data: { tools: ALL_ON } }]);
  const s = new ToolSwitches();
  const { log } = captureLog();
  assert.equal(await loadSettings(rpc, s, log), true);
  assert.deepEqual(ops, ["settings.get"]);
  assert.equal(s.isEnabled("send_message"), true);
});

test("loadSettings 首次失败重试一次后成功", async () => {
  const { rpc, ops } = fakeRpc([
    { ok: false, code: "THUNDERBIRD_TIMEOUT", message: "t" },
    { ok: true, data: { tools: DEFAULT_SWITCHES } },
  ]);
  const s = new ToolSwitches();
  const { log, warn } = captureLog();
  assert.equal(await loadSettings(rpc, s, log, { retryDelayMs: 1 }), true);
  assert.deepEqual(ops, ["settings.get", "settings.get"]);
  assert.equal(warn.length, 0);
  assert.equal(s.loaded, true);
});

test("loadSettings 两次都失败：返回 false，保持 fail-closed 并 warn", async () => {
  const { rpc, ops } = fakeRpc([
    { ok: false, code: "THUNDERBIRD_NOT_CONNECTED", message: "x" },
    { ok: false, code: "THUNDERBIRD_NOT_CONNECTED", message: "x" },
  ]);
  const s = new ToolSwitches();
  const { log, warn } = captureLog();
  assert.equal(await loadSettings(rpc, s, log, { retryDelayMs: 1 }), false);
  assert.equal(ops.length, 2);
  assert.equal(s.loaded, false);
  assert.equal(s.isEnabled("search_messages"), false);
  assert.equal(warn.length, 1);
});

test("loadSettings 收到非法快照视为失败", async () => {
  const { rpc } = fakeRpc([
    { ok: true, data: { tools: "bad" } },
    { ok: true, data: { tools: "bad" } },
  ]);
  const s = new ToolSwitches();
  const { log, warn } = captureLog();
  assert.equal(await loadSettings(rpc, s, log, { retryDelayMs: 1 }), false);
  assert.equal(s.loaded, false);
  assert.equal(warn.length, 1);
});
