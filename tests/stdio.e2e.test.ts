import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createInFlightGate } from "../src/stdio/main.ts";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const TOKEN = "t".repeat(43);
const AUTH = `Bearer ${TOKEN}`;

/**
 * e2e 一律真起进程：假远端（SDK 的 streamable HTTP server transport）+ 真 stdio 子进程。
 * 不用进程内 mock，因为要证明的正是「跨进程传输真的通了」。
 */

const PING_TOOL: Tool = {
  name: "ping_tool",
  title: "Ping",
  description: "把 arguments 原样回显；fail=true 时返回 isError 结果",
  inputSchema: {
    type: "object",
    properties: {
      echo: { type: "string", description: "任意字符串" },
      fail: { type: "boolean" },
    },
    required: ["echo"],
    additionalProperties: false,
  },
};

/** 慢工具：只用来证明「等在飞」逻辑真的生效，不是恰好够快。 */
const SLEEP_TOOL: Tool = {
  name: "sleep_tool",
  title: "Sleep",
  description: "睡 delayMs 毫秒后返回",
  inputSchema: {
    type: "object",
    properties: { delayMs: { type: "number" } },
    required: ["delayMs"],
    additionalProperties: false,
  },
};

type FakeRemote = {
  url: string;
  /** 记录收到的 callTool 参数，用于证明「参数确实到了远端」。 */
  calls: Array<Record<string, unknown>>;
  close: () => Promise<void>;
};

/**
 * 假远端：只暴露一个 `ping_tool`。
 * requireAuth 省略 = 不校验；给了就按字节比较 Authorization 头，不符返回 401。
 */
async function startFakeRemote(
  opts: { requireAuth?: string; port?: number; withSleepTool?: boolean } = {},
): Promise<FakeRemote> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const tools: Server[] = [];
  const calls: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e) }));
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (opts.requireAuth !== undefined && req.headers.authorization !== opts.requireAuth) {
      req.resume();
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const sid = req.headers["mcp-session-id"];
    let transport = typeof sid === "string" ? sessions.get(sid) : undefined;
    if (transport === undefined) {
      // 每个会话一个 transport + server，与真实宿主（src/bridge/http.ts）同构。
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, created);
        },
      });
      const mcp = new Server({ name: "fake-remote", version: "0.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: opts.withSleepTool === true ? [PING_TOOL, SLEEP_TOOL] : [PING_TOOL],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        calls.push(args);
        if (request.params.name === "sleep_tool") {
          const delayMs = typeof args.delayMs === "number" ? args.delayMs : 0;
          await new Promise<void>((r) => setTimeout(r, delayMs));
          return { content: [{ type: "text", text: `slept ${delayMs}` }] };
        }
        if (args.fail === true) {
          return { content: [{ type: "text", text: "boom" }], isError: true };
        }
        return { content: [{ type: "text", text: JSON.stringify(args) }] };
      });
      await mcp.connect(created);
      tools.push(mcp);
      transport = created;
    }
    await transport.handleRequest(req, res);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("假远端没拿到端口");

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: async () => {
      for (const t of sessions.values()) await t.close().catch(() => {});
      for (const s of tools) await s.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** 只把有值的环境变量交给子进程：StdioClientTransport 的 env 是 Record<string,string>。 */
function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...extra })) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function tokenFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-stdio-e2e-"));
  const file = path.join(dir, "token");
  fs.writeFileSync(file, AUTH);
  return file;
}

const liveChildren = new Set<ChildProcessWithoutNullStreams>();

test.after(() => {
  for (const child of liveChildren) child.kill();
  liveChildren.clear();
});

/** 真子进程：stdio 入口跑在独立进程里，和客户端看到的一致。 */
function spawnProxy(env: Record<string, string>): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/stdio/main.ts"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv(env),
  });
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  // 提前退出后再写 stdin 会 EPIPE，没有监听器会把测试进程一起带走。
  child.stdin.on("error", () => {});
  return child;
}

type StderrCapture = { child: ChildProcessWithoutNullStreams; text: () => string };

function captureStderr(child: ChildProcessWithoutNullStreams): StderrCapture {
  let buf = "";
  child.stderr.on("data", (c: Buffer) => (buf += c.toString("utf8")));
  return { child, text: () => buf };
}

function waitExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`进程 ${ms}ms 内未退出`)), ms);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** 用 SDK 的 stdio 客户端连真子进程；stderr 走管道便于断言。 */
async function withStdioClient<T>(
  env: Record<string, string>,
  fn: (client: Client, transport: StdioClientTransport) => Promise<T>,
): Promise<T> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--experimental-strip-types", "src/stdio/main.ts"],
    cwd: ROOT,
    env: childEnv(env),
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-stdio-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client, transport);
  } finally {
    await client.close();
  }
}

test("tools/list 与 tools/call 经 stdio 原样透传到远端", async () => {
  const remote = await startFakeRemote({ requireAuth: AUTH });
  try {
    const result = await withStdioClient(
      { TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() },
      async (client) => {
        const list = await client.listTools();
        const call = await client.callTool({
          name: "ping_tool",
          // 任意嵌套值都不许被改写/裁剪
          arguments: { echo: "hi", nested: { n: [1, 2], s: "x" } },
        });
        return { list, call };
      },
    );

    assert.deepEqual(
      result.list.tools.map((t) => t.name),
      ["ping_tool"],
    );
    // 客户端 schema 透传保真：字段逐字相等，不允许被 SDK/代理补默认值或裁剪
    assert.deepEqual(result.list.tools[0]?.inputSchema, PING_TOOL.inputSchema);

    // 远端收到的参数 = 客户端发出的参数（证明没有参数改写）
    assert.deepEqual(remote.calls, [{ echo: "hi", nested: { n: [1, 2], s: "x" } }]);

    assert.equal(result.call.isError, undefined);
    const content = result.call.content;
    assert.ok(Array.isArray(content) && content.length === 1);
    assert.equal(content[0]?.type, "text");
    const echoed = JSON.parse((content[0] as { text: string }).text);
    assert.deepEqual(echoed, { echo: "hi", nested: { n: [1, 2], s: "x" } });
  } finally {
    await remote.close();
  }
});

test("tools/call 的 isError 原样透传（不当成协议错误）", async () => {
  const remote = await startFakeRemote({ requireAuth: AUTH });
  try {
    const call = await withStdioClient(
      { TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() },
      (client) => client.callTool({ name: "ping_tool", arguments: { echo: "x", fail: true } }),
    );
    assert.equal(call.isError, true);
    assert.deepEqual(call.content, [{ type: "text", text: "boom" }]);
  } finally {
    await remote.close();
  }
});

test("运行中远端断开：本次调用回 JSON-RPC error，下次调用自动重连", async () => {
  const first = await startFakeRemote({ requireAuth: AUTH });
  const port = Number(new URL(first.url).port);
  try {
    await withStdioClient(
      { TBMAIL_BRIDGE_URL: first.url, TBMAIL_TOKEN_FILE: tokenFile() },
      async (client) => {
        const before = await client.callTool({ name: "ping_tool", arguments: { echo: "before" } });
        assert.deepEqual(JSON.parse(textOf(before)), { echo: "before" });

        // 远端整只消失（等价于 TB 退出）
        await first.close();
        // 代理不许自杀：本次调用必须变成可读的 JSON-RPC error
        await assert.rejects(() => client.callTool({ name: "ping_tool", arguments: { echo: "during" } }), /MCP error/);

        // 远端回来（等价于 TB 重启，端口不变）：下一次调用应自动重建连接
        const second = await startFakeRemote({ requireAuth: AUTH, port });
        try {
          const after = await client.callTool({ name: "ping_tool", arguments: { echo: "after" } });
          assert.deepEqual(JSON.parse(textOf(after)), { echo: "after" });
        } finally {
          await second.close();
        }
      },
    );
  } finally {
    await first.close();
  }
});

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  // SDK 的返回类型是若干兼容形状的联合；这里只取最常见的 text 块，取不到就断言失败。
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  assert.ok(Array.isArray(content) && content.length > 0, "结果里没有 content");
  const block = content[0]!;
  assert.equal(block.type, "text");
  return block.text ?? "";
}

test("stdout 全程只有 JSON-RPC 帧，日志一律走 stderr", async () => {
  const remote = await startFakeRemote({ requireAuth: AUTH });
  try {
    const { child, text: stderr } = captureStderr(
      spawnProxy({ TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() }),
    );
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));

    const lines = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw", version: "0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ];
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);

    const listResponse = await waitForLine(child, () => stdout, (msg) => msg.id === 2);
    assert.equal(listResponse.result.tools[0].name, "ping_tool");

    child.stdin.end();
    const code = await waitExit(child, 5000);
    assert.equal(code, 0);

    const outLines = stdout.split(/\r?\n/).filter((l) => l.trim() !== "");
    assert.ok(outLines.length >= 2, `stdout 行数过少：${stdout}`);
    for (const line of outLines) {
      // 任何一行解析失败 = stdout 混进了日志，客户端会直接崩
      assert.doesNotThrow(() => JSON.parse(line), `stdout 出现非 JSON 行: ${JSON.stringify(line)}`);
    }
    // stderr 允许有内容（它才是日志通道），但绝不能是空转：至少要有就绪提示
    assert.match(stderr(), /stdio/);
  } finally {
    await remote.close();
  }
});

test("客户端一次性写完就 end stdin：在飞请求仍必须拿到成功结果", async () => {
  const remote = await startFakeRemote({ requireAuth: AUTH });
  try {
    // 这正是真机冒烟暴露的时序缺陷：stdin end 一到就关远端，tools/list 被掐断成
    // {"code":-32000,"message":"MCP error -32000: Connection closed"}。
    const run = await runProxyToExit({
      env: { TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() },
      lines: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "raw", version: "0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
    });

    const list = run.messages.find((m) => m.id === 2);
    assert.ok(list !== undefined, `没收到 tools/list 响应；stdout=${run.stdout}`);
    assert.equal(list.error, undefined, `tools/list 被掐断：${JSON.stringify(list.error)}`);
    assert.equal(list.result.tools[0].name, "ping_tool");
    assert.equal(run.code, 0, `退出码异常；stderr=${run.stderr}`);
  } finally {
    await remote.close();
  }
});

test("慢工具（1.5s）在 stdin 提前 end 后仍跑完并回结果（证明真的在等在飞，而不是恰好够快）", async () => {
  const remote = await startFakeRemote({ requireAuth: AUTH, withSleepTool: true });
  try {
    const startedAt = Date.now();
    const run = await runProxyToExit({
      env: { TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() },
      lines: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "raw", version: "0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sleep_tool", arguments: { delayMs: 1500 } } },
      ],
    });
    const elapsed = Date.now() - startedAt;

    const call = run.messages.find((m) => m.id === 2);
    assert.ok(call !== undefined, `没收到 tools/call 响应；stdout=${run.stdout}`);
    assert.equal(call.error, undefined, `tools/call 被掐断：${JSON.stringify(call.error)}`);
    assert.deepEqual(call.result.content, [{ type: "text", text: "slept 1500" }]);
    // 进程必须真的活过那段延迟：提前退出不可能是「恰好够快」
    assert.ok(elapsed >= 1400, `进程只活了 ${elapsed}ms，没等慢工具跑完`);
    assert.equal(run.code, 0, `退出码异常；stderr=${run.stderr}`);
    assert.deepEqual(remote.calls, [{ delayMs: 1500 }]);
  } finally {
    await remote.close();
  }
});

test("远端 401 → stderr 指明 token 不一致并 exit 1（不挂起）", async () => {
  const remote = await startFakeRemote({ requireAuth: `Bearer ${"d".repeat(43)}` });
  try {
    const { child, text } = captureStderr(
      spawnProxy({ TBMAIL_BRIDGE_URL: remote.url, TBMAIL_TOKEN_FILE: tokenFile() }),
    );
    child.stdin.end();
    const code = await waitExit(child, 10_000);
    assert.equal(code, 1, `应快速失败，实际 code=${code}，stderr=${text()}`);
    assert.match(text(), /401/);
    assert.match(text(), /token/i);
  } finally {
    await remote.close();
  }
});

test("远端不可达 → stderr 提示 Thunderbird 未运行并 exit 1", async () => {
  // 先拿一个空闲端口再放掉，保证没人监听
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("拿不到空闲端口");
  const port = address.port;
  await new Promise<void>((r) => probe.close(() => r()));

  const { child, text } = captureStderr(
    spawnProxy({
      TBMAIL_BRIDGE_URL: `http://127.0.0.1:${port}/mcp`,
      TBMAIL_TOKEN_FILE: tokenFile(),
    }),
  );
  child.stdin.end();
  const code = await waitExit(child, 10_000);
  assert.equal(code, 1, `应快速失败，实际 code=${code}，stderr=${text()}`);
  assert.match(text(), /Thunderbird 未运行/);
});

test("token 文件缺失 → stderr 给指引并 exit 1", async () => {
  const { child, text } = captureStderr(
    spawnProxy({ TBMAIL_TOKEN_FILE: "/nope/token", TBMAIL_BRIDGE_URL: "http://127.0.0.1:9/mcp" }),
  );
  child.stdin.end();
  const code = await waitExit(child, 10_000);
  assert.equal(code, 1);
  assert.match(text(), /token/i);
  assert.match(text(), /npm run check/);
});

test("在飞闸门：drained 只有归零才放行，超时返回 false 且不改计数", async () => {
  const gate = createInFlightGate();
  assert.equal(await gate.drained(10), true, "空闲时必须立即放行");

  gate.enter();
  gate.enter();
  assert.equal(gate.count(), 2);

  // 超时不得篡改计数：stderr 那行「仍有 N 个请求未完成」要靠它。
  assert.equal(await gate.drained(50), false);
  assert.equal(gate.count(), 2);

  const pending = gate.drained(5_000);
  gate.leave();
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await new Promise<void>((r) => setTimeout(r, 20));
  assert.equal(settled, false, "还有一个在飞，不得提前放行");

  gate.leave();
  assert.equal(await pending, true, "归零后必须立即放行");
});

/**
 * 一次性把所有行写进 stdin（写完立刻 end），再收集到进程退出为止的全部输出。
 * 真机冒烟就是这个形状：客户端发完请求就关管道，而不是等响应再 end。
 */
async function runProxyToExit(opts: {
  env: Record<string, string>;
  lines: Array<Record<string, unknown>>;
}): Promise<{ code: number | null; stdout: string; stderr: string; messages: Array<Record<string, any>> }> {
  const { child, text: stderrText } = captureStderr(spawnProxy(opts.env));
  let stdout = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));

  child.stdin.end(`${opts.lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

  const code = await waitExit(child, 20_000);
  const messages: Array<Record<string, any>> = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      // 非 JSON 行由「stdout 只有 JSON-RPC」那条用例负责判红
    }
  }
  return { code, stdout, stderr: stderrText(), messages };
}

/** 等 stdout 里出现满足条件的 JSON-RPC 消息（逐行解析，坏行直接失败）。 */
function waitForLine(
  child: ChildProcessWithoutNullStreams,
  read: () => string,
  match: (msg: Record<string, any>) => boolean,
): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.stdout.off("data", check);
      reject(new Error(`等响应超时；已收到：${JSON.stringify(read())}`));
    }, 10_000);
    const check = () => {
      for (const line of read().split(/\r?\n/)) {
        if (!line.trim()) continue;
        let msg: Record<string, any>;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // 噪音由「stdout 只有 JSON-RPC」那条断言负责判红
        }
        if (match(msg)) {
          clearTimeout(timer);
          child.stdout.off("data", check);
          resolve(msg);
          return;
        }
      }
    };
    child.stdout.on("data", check);
    check();
  });
}
