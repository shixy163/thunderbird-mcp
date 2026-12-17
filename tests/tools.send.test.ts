import test from "node:test";
import assert from "node:assert/strict";
import { registerSendTool } from "../src/tools/send.ts";
import { BridgeError } from "../src/protocol/errors.ts";
import type { SendAuditEntry } from "../src/bridge/audit.ts";

type Call = [op: string, args: any, timeoutMs?: number];

function fakeRpc(handler: (op: string, args: any) => any) {
  const calls: Call[] = [];
  return {
    calls,
    request: async (op: string, args: any, timeoutMs?: number) => {
      calls.push([op, args, timeoutMs]);
      return handler(op, args);
    },
  };
}

function fakeMcp() {
  const tools: Array<{ name: string; config: any; handler: (args: any) => Promise<any> }> = [];
  const mcp = {
    registerTool: (name: string, config: any, handler: (args: any) => Promise<any>) => {
      tools.push({ name, config, handler });
      return {};
    },
  };
  return { mcp: mcp as any, tools };
}

function setup(handler: (op: string, args: any) => any) {
  const rpc = fakeRpc(handler);
  const { mcp, tools } = fakeMcp();
  const audits: SendAuditEntry[] = [];
  registerSendTool(mcp, rpc as any, { audit: (e) => audits.push(e) });
  const tool = tools.find((t) => t.name === "send_message")!;
  const run = async (args: any) => {
    const r = await tool.handler(args);
    return { res: r, body: JSON.parse(r.content[0].text) };
  };
  return { rpc, tool, audits, run };
}

test("注册 send_message，description 写明成功≠对方收到", () => {
  const { tool } = setup(() => ({ delivered: "submitted", queued_to_outbox: false }));
  assert.ok(tool);
  assert.equal(tool.config.title.length > 0, true);
  assert.match(tool.config.description, /已提交/);
  assert.match(tool.config.description, /不代表.*收到/);
});

test("默认 is_html=false，to/cc/bcc 归一化后发给扩展", async () => {
  const { rpc, run } = setup(() => ({ delivered: "submitted", queued_to_outbox: false, message_id: "<m@x>" }));
  const { res, body } = await run({ to: ["a@example.com"], subject: "s", body: "hello" });
  assert.equal(res.isError, undefined);
  assert.deepEqual(body, { ok: true, delivered: "submitted", queued_to_outbox: false, message_id: "<m@x>" });
  assert.equal(rpc.calls.length, 1);
  const [op, args, timeout] = rpc.calls[0];
  assert.equal(op, "messages.sendMessage");
  assert.deepEqual(args, {
    to: ["a@example.com"],
    cc: [],
    bcc: [],
    subject: "s",
    body: "hello",
    is_html: false,
  });
  assert.equal(timeout, 60_000);
});

test("is_html=true 原样透传，cc/bcc 透传", async () => {
  const { rpc, run } = setup(() => ({ delivered: "queued", queued_to_outbox: true }));
  const { body } = await run({
    to: ["a@example.com"],
    cc: ["c@example.com"],
    bcc: ["b@example.com"],
    subject: "",
    body: "<b>x</b>",
    is_html: true,
  });
  assert.deepEqual(body, { ok: true, delivered: "queued", queued_to_outbox: true });
  assert.equal("message_id" in body, false);
  assert.equal(rpc.calls[0][1].is_html, true);
  assert.deepEqual(rpc.calls[0][1].cc, ["c@example.com"]);
  assert.deepEqual(rpc.calls[0][1].bcc, ["b@example.com"]);
});

test("总地址数 > 100 → BAD_REQUEST 且不调 rpc", async () => {
  const { rpc, run } = setup(() => ({ delivered: "submitted", queued_to_outbox: false }));
  const many = Array.from({ length: 101 }, (_, i) => `u${i}@example.com`);
  const { res, body } = await run({ to: many, subject: "s", body: "b" });
  assert.equal(res.isError, true);
  assert.equal(body.code, "BAD_REQUEST");
  assert.equal(rpc.calls.length, 0);
});

test("恰好 100 个地址允许", async () => {
  const { rpc, run } = setup(() => ({ delivered: "submitted", queued_to_outbox: false }));
  const many = Array.from({ length: 100 }, (_, i) => `u${i}@example.com`);
  const { body } = await run({ to: many.slice(0, 90), cc: many.slice(90), subject: "s", body: "b" });
  assert.equal(body.ok, true);
  assert.equal(rpc.calls.length, 1);
});

test("rpc 抛错：返回统一错误契约，并写失败审计", async () => {
  const { run, audits } = setup(() => {
    throw new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未运行");
  });
  const { res, body } = await run({ to: ["a@example.com"], subject: "s", body: "hello" });
  assert.equal(res.isError, true);
  assert.deepEqual(body, {
    ok: false,
    code: "THUNDERBIRD_NOT_CONNECTED",
    message: "Thunderbird 未运行",
    retryable: true,
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, false);
  assert.equal(audits[0].code, "THUNDERBIRD_NOT_CONNECTED");
  assert.equal(audits[0].body_chars, 5);
  assert.equal("delivered" in audits[0], false);
});

test("成功也写审计，且审计抛异常不影响工具结果", async () => {
  const rpc = fakeRpc(() => ({ delivered: "submitted", queued_to_outbox: false }));
  const { mcp, tools } = fakeMcp();
  const audits: SendAuditEntry[] = [];
  registerSendTool(mcp, rpc as any, {
    audit: (e) => {
      audits.push(e);
      throw new Error("disk full");
    },
  });
  const r = await tools[0].handler({ to: ["a@example.com"], subject: "s", body: "hello" });
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].ok, true);
  assert.equal(audits[0].delivered, "submitted");
  assert.equal(audits[0].body_chars, 5);
  assert.equal("body" in audits[0], false);
});
