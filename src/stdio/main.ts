import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPError, StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { BridgeError } from "../protocol/errors.ts";
import { loadConfig, type StdioConfig } from "./config.ts";

/**
 * stdio 入口（独立进程里的纯转发器）。
 *
 * 为什么不是「宿主换个传输」：宿主的 stdin/stdout 已被 native messaging 占用（与 TB 通信），
 * 所以这里起一个独立进程：
 *   MCP 客户端 --stdio--> 本进程 --streamable HTTP--> 127.0.0.1:8765/mcp --> 宿主 --> TB
 *
 * 三条硬规则：
 * 1. stdout 只能写 JSON-RPC 帧；所有日志/提示一律 stderr。
 * 2. 纯转发：不做工具名映射、参数改写、结果加工；不实现 resources/prompts。
 * 3. 失败要快：token 缺失/非法、远端连不上、远端 401 → stderr 写可读原因 + exit 1。
 */

const NAME = "tbmail-stdio-proxy";
const VERSION = "0.1.0";
/** 启动/重连的握手超时：TB 没开时必须几秒内报错，而不是挂满 SDK 默认的 60s。 */
const CONNECT_TIMEOUT_MS = 10_000;
/**
 * stdin 结束后给「在飞请求」的收尾时间。
 *
 * 真机冒烟暴露的时序缺陷：客户端常把 initialize / notifications/initialized / tools/list
 * 一次性写进 stdin 后立刻关管道，若一遇到 end 就关远端，已经派发的 tools/list 会被掐成
 * `MCP error -32000: Connection closed`。所以先等在飞归零，超时才强制关。
 */
const IN_FLIGHT_GRACE_MS = 10_000;

/** `fs.writeSync` 保证 stderr 在 process.exit 前真的落地（管道的 write 是异步的）。 */
function log(message: string): void {
  fs.writeSync(2, `[tbmail-stdio] ${message}\n`);
}

function die(reason: string): never {
  log(reason);
  process.exit(1);
}

type RemoteConn = { client: Client };

/**
 * 在飞请求闸门。
 *
 * SDK 的 StdioServerTransport 收到 data 就同步派发所有帧，handler 却是异步跑的；
 * stdin 的 end 事件随后就到。没有这道闸门，「end → 关远端」必然掐断刚派发的请求。
 */
export type InFlightGate = {
  /** handler 入口 +1。 */
  enter: () => void;
  /** handler 出口（finally）-1。 */
  leave: () => void;
  count: () => number;
  /** 等归零；超时返回 false（仍有请求在飞）。 */
  drained: (ms: number) => Promise<boolean>;
};

export function createInFlightGate(): InFlightGate {
  let inFlight = 0;
  const waiters = new Set<() => void>();

  function settle(): void {
    if (inFlight !== 0) return;
    for (const notify of waiters) notify();
    waiters.clear();
  }

  return {
    enter() {
      inFlight++;
    },
    leave() {
      if (inFlight > 0) inFlight--;
      settle();
    },
    count: () => inFlight,
    drained(ms: number) {
      if (inFlight === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const notify = (): void => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiters.delete(notify);
          resolve(false);
        }, ms);
        waiters.add(notify);
      });
    },
  };
}

export type RemoteLink = {
  /** 起手连接（initialize），失败直接抛——调用方负责翻译成 stderr + exit 1。 */
  connect: () => Promise<void>;
  listTools: (params?: unknown) => Promise<ListToolsResult>;
  callTool: (params: unknown) => Promise<CallToolResult>;
  /** 远端在 initialize 里给的说明，原样转给本地客户端。 */
  instructions: () => string | undefined;
  close: () => Promise<void>;
};

/**
 * 到远端的连接：懒建 + 失败即弃。
 *
 * 断线策略（spec §3.3）：不自杀、不盲目重试 tool 调用（写操作可能已生效），
 * 而是把错误回给客户端并丢掉连接，下一次调用自然重建。
 */
export function createRemoteLink(cfg: StdioConfig): RemoteLink {
  let active: RemoteConn | null = null;
  let pending: Promise<RemoteConn> | null = null;
  let lastInstructions: string | undefined;

  async function dial(): Promise<RemoteConn> {
    const transport = new StreamableHTTPClientTransport(cfg.url, {
      // token 文件内容整行就是完整头值（含 `Bearer `）
      requestInit: { headers: { Authorization: cfg.token } },
    });
    const client = new Client({ name: NAME, version: VERSION }, { capabilities: {} });
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    lastInstructions = client.getInstructions();
    return { client };
  }

  function conn(): Promise<RemoteConn> {
    if (active !== null) return Promise.resolve(active);
    if (pending === null) {
      pending = dial().then(
        (c) => {
          active = c;
          pending = null;
          return c;
        },
        (e: unknown) => {
          pending = null;
          throw e;
        },
      );
    }
    return pending;
  }

  /** 丢弃当前连接；不 await 关闭，避免 error 路径被「远端无响应」拖住。 */
  function discard(): void {
    const old = active;
    active = null;
    if (old === null) return;
    old.client.close().catch(() => {});
  }

  async function forward<T>(call: (c: Client) => Promise<T>): Promise<T> {
    const { client: c } = await conn();
    try {
      return await call(c);
    } catch (e) {
      // McpError = 远端正常返回的 JSON-RPC error（参数错、工具不存在等）：是业务结果，连接仍然可用。
      // 其余都是传输/会话层故障（401、session 404、fetch 失败），丢掉连接等下次重建。
      if (!(e instanceof McpError)) {
        log(`远端请求失败，已丢弃连接（下次调用自动重连）：${describe(e)}`);
        discard();
      }
      throw e;
    }
  }

  return {
    async connect() {
      await conn();
    },
    listTools(params?: unknown) {
      return forward((c) => c.listTools(params as never));
    },
    callTool(params: unknown) {
      // SDK 的 callTool 返回 CallToolResult | 旧版兼容形状；这里只做类型收窄，不改数据。
      return forward((c) => c.callTool(params as never)) as Promise<CallToolResult>;
    },
    instructions() {
      return lastInstructions;
    },
    async close() {
      const old = active;
      active = null;
      if (old !== null) await old.client.close().catch(() => {});
    },
  };
}

/**
 * 本地 MCP server：只注册 tools/list 与 tools/call，两个都是纯转发。
 * 低层 `Server` 会自己处理 initialize/ping，并把 handler 抛出的 McpError 原样变成 JSON-RPC error。
 */
export function createStdioServer(link: RemoteLink, gate: InFlightGate = createInFlightGate()): Server {
  const server = new Server(
    { name: NAME, version: VERSION },
    { capabilities: { tools: {} }, instructions: link.instructions() },
  );
  // 两个 handler 都过闸门：退出时要知道「还有几个请求没跑完」。
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    gate.enter();
    try {
      return await link.listTools(request.params);
    } finally {
      gate.leave();
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    gate.enter();
    try {
      return await link.callTool(request.params);
    } finally {
      gate.leave();
    }
  });
  return server;
}

export async function main(): Promise<void> {
  let cfg: StdioConfig;
  try {
    cfg = loadConfig();
  } catch (e) {
    die(configFailureText(e));
  }

  const link = createRemoteLink(cfg);
  const gate = createInFlightGate();
  try {
    await link.connect();
  } catch (e) {
    die(connectFailureText(cfg, e));
  }

  const server = createStdioServer(link, gate);
  const stdio = new StdioServerTransport();

  let stopping = false;
  const shutdown = (code: number): void => {
    if (stopping) return;
    stopping = true;
    // 不直接 process.exit：实测（Node 24/Windows）在 stdin end/close 后的回调里退出，
    // undici 还有正在关闭的句柄时会撞 libuv 断言（async.c:76，子进程返回 0xC0000409）。
    // 改为「关远端连接 + 让事件循环自然排空」，退出码用 exitCode 表达；
    // 只在极端卡住时用 unref 的兜底定时器强退（unref 所以它本身不会拖住循环）。
    //
    // 顺序很重要（真机冒烟抓到的缺陷）：stdin 一 end 就关远端会掐断已派发但还没返回的
    // tools/list / tools/call，客户端拿到的是 Connection closed 而不是结果。
    // 所以先等在飞归零（最多 10s）→ 关远端（2s 兜底）→ 事件循环排空 / 5s 硬退。
    process.stdin.pause();
    void (async () => {
      const drained = await gate.drained(IN_FLIGHT_GRACE_MS);
      if (!drained) {
        log(`stdin 已结束，仍有 ${gate.count()} 个请求未完成（已等 ${IN_FLIGHT_GRACE_MS / 1000}s），强制关闭`);
      }
      await Promise.race([link.close(), new Promise<void>((r) => setTimeout(r, 2000).unref())]);
      process.exitCode = code;
      // 兜底：正常路径靠事件循环自然排空退出（见上），只有卡住时才走到这里。
      setTimeout(() => process.exit(code), 5000).unref();
    })();
  };
  stdio.onclose = () => shutdown(0);
  // SDK 的 StdioServerTransport 只监听 data/error，不处理 stdin 结束：这里得自己收尾，
  // 否则客户端关掉 stdio 后代理进程会一直挂着（e2e 的 exit 断言就是抓这个）。
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  // 客户端消失后写 stdout 会 EPIPE；没有监听器会变成未捕获异常。
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") shutdown(0);
    else log(`写 stdout 失败：${describe(e)}`);
  });
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  try {
    await server.connect(stdio);
  } catch (e) {
    die(`stdio 传输启动失败：${describe(e)}`);
  }
  log(`已连接远端 ${cfg.url.href}；stdio 入口就绪（此处是唯一的日志通道，stdout 只走 JSON-RPC）`);
}

// ---------------------------------------------------------------- 错误文案

function configFailureText(e: unknown): string {
  if (e instanceof BridgeError && e.code === "PERMISSION_DENIED") {
    return [
      `token 不可用（PERMISSION_DENIED）：${e.message}`,
      "  处理：确认 Thunderbird 正在运行（宿主会生成 ~/.tbmail-mcp/token），并跑 npm run check 核对；",
      "        或用环境变量 TBMAIL_TOKEN_FILE 指向宿主实际使用的 token 文件。",
    ].join("\n");
  }
  return `配置非法：${describe(e)}`;
}

function connectFailureText(cfg: StdioConfig, e: unknown): string {
  if (e instanceof StreamableHTTPError && e.code === 401) {
    return [
      `远端拒绝凭据（HTTP 401）：${cfg.url.href}`,
      `  token 与宿主不一致，当前 token 文件：${cfg.tokenFile}`,
      "  处理：跑 npm run check 核对 token；若刚重装过宿主，重读 ~/.tbmail-mcp/token 后重试。",
    ].join("\n");
  }
  if (isNetworkFailure(e)) {
    return [
      `连不上远端 ${cfg.url.href}：Thunderbird 未运行？`,
      "  宿主由 Thunderbird 拉起，TB 关掉端口就消失。",
      "  处理：启动 Thunderbird → 跑 npm run check 确认「扩展已连接」→ 再重试。",
      `  详情：${describe(e)}`,
    ].join("\n");
  }
  return [
    `连不上远端 ${cfg.url.href}：${describe(e)}`,
    "  处理：确认 Thunderbird 正在运行并跑 npm run check；",
    `        确认 token 文件与宿主一致：${cfg.tokenFile}`,
  ].join("\n");
}

/** 顺手把 cause 链上出现的信息拼进去：SDK/undici 常把真正原因藏在 cause 里。 */
function describe(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur !== undefined && cur !== null && depth < 4; depth++) {
    const msg = cur instanceof Error ? cur.message : String(cur);
    const code = (cur as { code?: unknown }).code;
    parts.push(typeof code === "string" || typeof code === "number" ? `${msg} (${code})` : msg);
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }
  return [...new Set(parts)].join(" ← ");
}

function isNetworkFailure(e: unknown): boolean {
  const netCodes = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNRESET",
    "ETIMEDOUT",
    "EHOSTUNREACH",
    "ENETUNREACH",
  ]);
  let cur: unknown = e;
  for (let depth = 0; cur !== undefined && cur !== null && depth < 4; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && netCodes.has(code)) return true;
    if (cur instanceof Error && /fetch failed|ECONNREFUSED/i.test(cur.message)) return true;
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

// 入口：`import` 方（测试）不该因为加载而启动进程，用直接执行判断。
if (process.argv[1] !== undefined) {
  const entry = process.argv[1].replace(/\\/g, "/");
  if (entry.endsWith("/src/stdio/main.ts") || entry.endsWith("/dist/stdio.cjs") || entry.endsWith("/dist/stdio.mjs")) {
    await main();
  }
}
