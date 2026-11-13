import test from "node:test";
import assert from "node:assert/strict";
import { RpcClient } from "../src/protocol/rpc.ts";
import { BridgeError } from "../src/protocol/errors.ts";

function harness() {
  const sent: any[] = [];
  const rpc = new RpcClient((f) => sent.push(f), { defaultTimeoutMs: 50 });
  rpc.setConnected(true);
  return { rpc, sent };
}

test("request 发出 req 帧，回包解析为 data", async () => {
  const { rpc, sent } = harness();
  const p = rpc.request("messages.query", { subject: "x" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].t, "req");
  assert.equal(sent[0].op, "messages.query");
  rpc.feed({ t: "res", id: sent[0].id, ok: true, data: { n: 1 } });
  assert.deepEqual(await p, { n: 1 });
});

test("未连接时立即抛 THUNDERBIRD_NOT_CONNECTED 且不发帧", async () => {
  const { rpc, sent } = harness();
  rpc.setConnected(false);
  await assert.rejects(() => rpc.request("messages.query", {}), (e: any) => e.code === "THUNDERBIRD_NOT_CONNECTED");
  // 连接检查必须先于发送：若实现先发帧再检查，sent.length 会变成 1
  assert.equal(sent.length, 0);
});

test("白名单外的 op 抛 BAD_REQUEST 且不发送", async () => {
  const { rpc, sent } = harness();
  await assert.rejects(() => rpc.request("messages.sendMessage", {}), (e: any) => e.code === "BAD_REQUEST");
  assert.equal(sent.length, 0);
});

test("超时抛 THUNDERBIRD_TIMEOUT 并清空挂起表", async () => {
  const { rpc } = harness();
  await assert.rejects(() => rpc.request("messages.query", {}, 10), (e: any) => e.code === "THUNDERBIRD_TIMEOUT" && e.retryable === true);
  // 挂起表必须已清空：若超时回调漏掉 #pending.delete，这里会是 1
  assert.equal(rpc.pendingCount, 0);
});

test("扩展返回未知 code 降级为 INTERNAL", async () => {
  const { rpc, sent } = harness();
  const p = rpc.request("messages.query", {});
  rpc.feed({ t: "res", id: sent[0].id, ok: false, code: "WAT_UNKNOWN", message: "x" });
  const err: any = await p.then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof BridgeError, "应当以 BridgeError reject");
  assert.equal(err.code, "INTERNAL"); // 非白名单外的码不得透传（错误值会是 "WAT_UNKNOWN"）
});

test("扩展返回的失败码透传", async () => {
  const { rpc, sent } = harness();
  const p = rpc.request("messages.getFull", { id: "1" });
  rpc.feed({ t: "res", id: sent[0].id, ok: false, code: "MESSAGE_NOT_FOUND", message: "nope" });
  await assert.rejects(() => p, (e: any) => e instanceof BridgeError && e.code === "MESSAGE_NOT_FOUND");
});
