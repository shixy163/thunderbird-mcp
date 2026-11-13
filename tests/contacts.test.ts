import test from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DEFAULT_CONTACTS_LIMIT,
  MAX_CONTACTS_LIMIT,
  buildContactsQuery,
  invokeSearchContacts,
  registerContactsTool,
  shapeContacts,
} from "../src/tools/contacts.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * search_addressbook 的护栏：只做「入参夹紧 → contacts.quickSearch → DTO 归一化」。
 * 适配层（extension/adapters/contacts.js）已有独立测试，这里只锁宿主侧契约。
 */

type Call = [op: string, args: any, timeoutMs?: number];

function fakeRpc(reply: unknown) {
  const calls: Call[] = [];
  return {
    calls,
    request: async (op: string, args: any, timeoutMs?: number) => {
      calls.push([op, args, timeoutMs]);
      if (typeof reply === "function") return (reply as any)(args);
      return reply;
    },
  };
}

function fakeMcp() {
  const tools: Array<{ name: string; config: any; handler: (args: any) => Promise<any> }> = [];
  return {
    tools,
    mcp: {
      registerTool: (name: string, config: any, handler: (args: any) => Promise<any>) => {
        tools.push({ name, config, handler });
        return {};
      },
    } as unknown as McpServer,
  };
}

test("入参夹紧：limit 默认 10、上限 50、下限 1", () => {
  assert.equal(DEFAULT_CONTACTS_LIMIT, 10);
  assert.equal(MAX_CONTACTS_LIMIT, 50);
  assert.deepEqual(buildContactsQuery({ query: "张" }), { query: "张", limit: 10 });
  assert.equal(buildContactsQuery({ query: "张", limit: 999 }).limit, 50);
  assert.equal(buildContactsQuery({ query: "张", limit: 0 }).limit, 1);
  assert.equal(buildContactsQuery({ query: "张", limit: -3 }).limit, 1);
  // 小数向下取整，别把 2.7 变成 3 条以外的语义
  assert.equal(buildContactsQuery({ query: "张", limit: 2.7 }).limit, 2);
});

test("空 query 报 BAD_REQUEST（不做全量导出）", () => {
  for (const query of ["", "   ", undefined as any]) {
    assert.throws(
      () => buildContactsQuery({ query }),
      (e: any) => e instanceof BridgeError && e.code === "BAD_REQUEST",
      `未拦住 query=${JSON.stringify(query)}`,
    );
  }
});

test("query 前后空白被裁掉后再下传", async () => {
  const rpc = fakeRpc([]);
  await invokeSearchContacts(rpc as any, { query: "  张三  " });
  assert.deepEqual(rpc.calls, [["contacts.quickSearch", { query: "张三", limit: 10 }, undefined]]);
});

test("扩展返回的 DTO 原样归一化（缺字段不编造）", () => {
  const out = shapeContacts([
    {
      id: "c1",
      display_name: "张三",
      emails: ["a@x.com", "b@x.com"],
      organization: "ACME",
      phone: "123",
    },
    { id: "c2", display_name: "", emails: [], organization: "", phone: null },
    { id: "c3" },
  ]);
  assert.deepEqual(out, [
    { id: "c1", display_name: "张三", emails: ["a@x.com", "b@x.com"], organization: "ACME", phone: "123" },
    { id: "c2", display_name: "", emails: [] },
    { id: "c3", display_name: "", emails: [] },
  ]);
  // 非字符串邮箱 / 非数组 emails 一律丢弃，不把对象塞进契约
  assert.deepEqual(shapeContacts([{ id: "c4", emails: ["a@x.com", 42, null], phone: 7 }]), [
    { id: "c4", display_name: "", emails: ["a@x.com"] },
  ]);
});

test("扩展返回非数组时报 INTERNAL（契约破坏不能静默成 0 条）", () => {
  for (const bad of [null, undefined, "[]", { contacts: [] }]) {
    assert.throws(
      () => shapeContacts(bad),
      (e: any) => e instanceof BridgeError && e.code === "INTERNAL",
      `未拦住 ${JSON.stringify(bad)}`,
    );
  }
});

test("registerContactsTool 注册 search_addressbook 并返回 {ok, contacts}", async () => {
  const { tools, mcp } = fakeMcp();
  const rpc = fakeRpc([{ id: "c1", display_name: "张三", emails: ["a@x.com"] }]);
  registerContactsTool(mcp, rpc as any);
  assert.deepEqual(
    tools.map((x) => x.name),
    ["search_addressbook"],
  );
  const tool = tools[0];
  assert.ok(tool.config.description, "缺少 description");
  assert.ok(tool.config.inputSchema.query, "缺少 query 入参");

  const r = await tool.handler({ query: "张", limit: 3 });
  assert.equal(r.isError, undefined);
  assert.deepEqual(JSON.parse(r.content[0].text), {
    ok: true,
    contacts: [{ id: "c1", display_name: "张三", emails: ["a@x.com"] }],
  });
  assert.deepEqual(rpc.calls[0], ["contacts.quickSearch", { query: "张", limit: 3 }, undefined]);
});

test("search_addressbook 把失败翻译成结构化错误", async () => {
  const { tools, mcp } = fakeMcp();
  const rpc = {
    request: async () => {
      throw new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接");
    },
  };
  registerContactsTool(mcp, rpc as any);
  const r = await tools[0].handler({ query: "张" });
  assert.equal(r.isError, true);
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, false);
  assert.equal(body.code, "THUNDERBIRD_NOT_CONNECTED");
  assert.equal(body.retryable, true);
});
