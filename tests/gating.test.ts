import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createBridgeServer } from "../src/bridge/server.ts";
import { ToolSwitches, TOOL_NAMES, DEFAULT_SWITCHES } from "../src/bridge/settings.ts";

const ALL_ON: Record<string, boolean> = Object.fromEntries(TOOL_NAMES.map((n) => [n, true]));
const ALL_OFF: Record<string, boolean> = Object.fromEntries(TOOL_NAMES.map((n) => [n, false]));

function fakeRpc(handler: (op: string, args: any) => any = () => ({ updated: 1, failed: [] })) {
  return {
    request: async (op: string, args: any) => handler(op, args),
  };
}

async function connect(switches: ToolSwitches, rpc = fakeRpc()) {
  const mcp = createBridgeServer({ rpc: rpc as any, switches, audit: () => {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChanged++;
  });
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    mcp,
    get listChanged() {
      return listChanged;
    },
    close: async () => {
      await client.close();
      await mcp.close();
    },
  };
}

async function toolNames(client: Client): Promise<string[]> {
  const r = await client.listTools();
  return r.tools.map((t) => t.name);
}

function textOf(r: any): any {
  return JSON.parse(r.content[0].text);
}

test("快照未加载时 fail-closed：工具列表为空，调用也返回 TOOL_DISABLED", async () => {
  const switches = new ToolSwitches();
  const c = await connect(switches);
  try {
    assert.deepEqual(await toolNames(c.client), []);
    const r = await c.client.callTool({ name: "search_messages", arguments: {} });
    assert.equal(r.isError, true);
    assert.equal(textOf(r).code, "TOOL_DISABLED");
  } finally {
    await c.close();
  }
});

test("默认快照：tools/list 为 10 个（无 send_message）", async () => {
  const switches = new ToolSwitches();
  switches.apply({ tools: DEFAULT_SWITCHES });
  const c = await connect(switches);
  try {
    const names = await toolNames(c.client);
    assert.equal(names.length, 10);
    assert.equal(names.includes("send_message"), false);
    assert.equal(names.includes("search_messages"), true);
  } finally {
    await c.close();
  }
});

test("全部启用后 11 个，且已连接客户端收到 tools/list_changed", async () => {
  const switches = new ToolSwitches();
  switches.apply({ tools: DEFAULT_SWITCHES });
  const c = await connect(switches);
  try {
    switches.apply({ tools: ALL_ON });
    for (let i = 0; i < 100 && c.listChanged === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(c.listChanged, 1);
    const names = await toolNames(c.client);
    assert.equal(names.length, 11);
    assert.equal(names.includes("send_message"), true);
  } finally {
    await c.close();
  }
});

test("禁用某工具后从列表消失，直接调用返回结构化 TOOL_DISABLED", async () => {
  const switches = new ToolSwitches();
  switches.apply({ tools: ALL_ON });
  let called = 0;
  const c = await connect(
    switches,
    fakeRpc(() => {
      called++;
      return { messages: [] };
    }),
  );
  try {
    switches.apply({ tools: { ...ALL_ON, search_messages: false } });
    const names = await toolNames(c.client);
    assert.equal(names.length, 10);
    assert.equal(names.includes("search_messages"), false);

    const r = await c.client.callTool({ name: "search_messages", arguments: {} });
    assert.equal(r.isError, true);
    assert.deepEqual(textOf(r), {
      ok: false,
      code: "TOOL_DISABLED",
      message: "该工具已在 Thunderbird 选项页中被禁用",
      retryable: false,
    });
    assert.equal(called, 0, "被禁用工具不得触达 rpc");
  } finally {
    await c.close();
  }
});

test("在飞调用跑完，不受中途禁用影响；之后的调用被拒", async () => {
  const switches = new ToolSwitches();
  switches.apply({ tools: ALL_ON });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const c = await connect(
    switches,
    fakeRpc(async () => {
      calls++;
      if (calls === 1) await gate;
      return { updated: 1, failed: [] };
    }),
  );
  try {
    const inflight = c.client.callTool({ name: "mark_read", arguments: { ids: [1], read: true } });
    // 等请求确实进到 handler（rpc 被调一次）
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));

    switches.apply({ tools: { ...ALL_ON, mark_read: false } });
    release();
    const first = await inflight;
    assert.equal(first.isError, undefined, "在飞调用应正常完成");

    const second = await c.client.callTool({ name: "mark_read", arguments: { ids: [1], read: true } });
    assert.equal(second.isError, true);
    assert.equal(textOf(second).code, "TOOL_DISABLED");
    assert.equal(calls, 1);
  } finally {
    await c.close();
  }
});

test("关闭会话后取消 switches 订阅", async () => {
  const switches = new ToolSwitches();
  switches.apply({ tools: DEFAULT_SWITCHES });
  const c = await connect(switches);
  await c.close();
  // 如果没退订，这里 apply 会调 sendToolListChanged 抛错（无传输）；不能抛
  assert.doesNotThrow(() => switches.apply({ tools: ALL_OFF }));
});
