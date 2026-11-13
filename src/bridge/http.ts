import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import type { FileLogger } from "./log.ts";

export type HttpDeps = {
  /**
   * 每个 MCP 会话装配一个独立 server 实例。
   * 不能用单个 McpServer：SDK 的 transport 只允许 initialize 一次，
   * 复用同一个 transport 会让 MCP 客户端重启重连时直接拿到 400。
   */
  createServer: () => McpServer;
  /** 只用于 /healthz 报告连接状态，不暴露任何邮件内容。 */
  rpc: RpcClient;
  /**
   * 裸 token（不含 `Bearer `）。null 表示启动时没有可用凭据：
   * 此时所有 /mcp 请求一律 403，绝不退化成「无鉴权放行」。
   */
  token: string | null;
  port: number;
  /** 只允许 127.0.0.1；传其它值直接抛 BAD_REQUEST，不靠调用方自律。 */
  host?: string;
  logger: FileLogger;
  /** 空闲会话保留时长，默认 30 分钟。 */
  sessionTtlMs?: number;
  /** 同时存在的会话上限，默认 8。 */
  maxSessions?: number;
};

export type HttpHandle = { port: number; close: () => Promise<void> };

/** 请求体上限：本服务只收本机 JSON-RPC 小包，超限直接拒绝。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS = 8;

/** 清扫周期夹在 [10ms, 30s]：TTL 很短时按 TTL 扫，TTL 很长时也不必等半小时。 */
const MIN_SWEEP_INTERVAL_MS = 10;
const MAX_SWEEP_INTERVAL_MS = 30_000;

/** 会话记录：TTL 用墙钟，容量淘汰用单调序号（同毫秒也能稳定判出「最久未活动」）。 */
type Session = {
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
  lastUsedSeq: number;
};

/** 请求体超限：必须与「JSON 坏包」区分开，前者 413、后者 400。 */
class PayloadTooLargeError extends Error {
  constructor() {
    super("payload too large");
    this.name = "PayloadTooLargeError";
  }
}

export async function startHttp(deps: HttpDeps): Promise<HttpHandle> {
  const host = deps.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new BridgeError("BAD_REQUEST", `host 只允许 127.0.0.1，收到 ${host}`);
  }
  const ttlMs = deps.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new BridgeError("BAD_REQUEST", `sessionTtlMs 必须是正数，收到 ${deps.sessionTtlMs}`);
  }
  const maxSessions = deps.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new BridgeError("BAD_REQUEST", `maxSessions 必须是正整数，收到 ${deps.maxSessions}`);
  }

  /** sessionId -> 会话；每个会话一个 transport，互不干扰。 */
  const sessions = new Map<string, Session>();
  /** 单调递增的「最后活动」序号，用于容量淘汰时稳定地选出最久未活动的会话。 */
  let touchSeq = 0;
  let closed = false;

  const server = http.createServer((req, res) => {
    // res 已销毁时 sendJson 会抛，必须在这里兜住，否则是 unhandled rejection。
    handle(req, res).catch((e: unknown) => {
      deps.logger.error(`请求处理失败: ${String(e)}`);
      try {
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
        else res.end();
      } catch {
        // res 已经不可写，没有可补救的
      }
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";

    if (pathname === "/healthz") {
      drain(req);
      sendJson(res, 200, { ok: true, connected: deps.rpc.connected });
      return;
    }

    if (pathname !== "/mcp") {
      drain(req);
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (deps.token === null) {
      deps.logger.error(`403 ${method} ${pathname} no-usable-token`);
      drain(req);
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    if (!tokenMatches(req.headers.authorization ?? "", deps.token)) {
      // 只记方法+路径：绝不把收到的 Authorization 头写进日志。
      deps.logger.error(`401 ${method} ${pathname}`);
      drain(req);
      sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      return;
    }

    deps.logger.info(`mcp ${method} ${pathname}`);

    if (method !== "POST") {
      // GET（SSE 流）与 DELETE（结束会话）都必须带上已知的会话 id。
      const known = requestedSession(req);
      if (known === undefined) {
        drain(req);
        sendJson(res, 404, { error: "session not found" });
        return;
      }
      // 与 POST 同理：先在开始处 refresh，避免长时间打开的 SSE 流被 TTL 清扫误杀。
      touch(known.transport);
      await known.transport.handleRequest(req, res);
      // DELETE 已经把会话关掉（touch 会发现已不在 Map）；GET 则刷新存活时间。
      touch(known.transport);
      return;
    }

    // 读 body 之前先看声明长度：已经超限就不必把几 MB 收进来。
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      deps.logger.warn(`413 ${method} ${pathname} content-length=${declared}`);
      rejectTooLarge(req, res);
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      if (e instanceof PayloadTooLargeError) {
        deps.logger.warn(`413 ${method} ${pathname} body-too-large`);
        rejectTooLarge(req, res);
        return;
      }
      const err = e instanceof BridgeError ? e : new BridgeError("BAD_REQUEST", "请求体读取失败");
      deps.logger.error(`400 ${method} ${pathname} ${err.message}`);
      drain(req);
      sendJson(res, 400, { error: "bad request" });
      return;
    }

    const headerSessionId = rawSessionId(req);
    const existing = headerSessionId === undefined ? undefined : sessions.get(headerSessionId);

    if (headerSessionId !== undefined && existing === undefined) {
      // 带了 id 却查不到：会话已因重启/超时/容量淘汰消失，让客户端重新 initialize。
      deps.logger.info(`404 ${method} ${pathname} unknown-mcp-session-id`);
      drain(req);
      sendJson(res, 404, { error: "session not found" });
      return;
    }

    const isNewSession = existing === undefined;
    let transport: StreamableHTTPServerTransport;

    if (existing !== undefined) {
      transport = existing.transport;
    } else {
      if (!isInitializeBody(body)) {
        // 无 session id 又不是 initialize：客户端漏带 header，明确 400。
        deps.logger.error(`400 ${method} ${pathname} missing-mcp-session-id`);
        sendJson(res, 400, { error: "mcp-session-id required" });
        return;
      }
      transport = await openSession();
    }

    try {
      // 请求**开始**时先 refresh 一次：长请求（tools/call 可达 30-60s）会跳越 TTL 边界，
      // 只在完成后 touch 会让在飞会话被当成空闲清掉（表现为「已执行但客户端拿到断连」）。
      if (!isNewSession) touch(transport);
      await transport.handleRequest(req, res, body);
      if (!isNewSession) touch(transport);
    } finally {
      // initialize 被打回（坏版本/坏参数）时会话不会进 Map，transport 不能留着。
      if (isNewSession && !isRegistered(transport)) await transport.close();
    }
  }

  /** 只认 Map 里已有的会话；未知/缺失一律 undefined。 */
  function requestedSession(req: http.IncomingMessage): Session | undefined {
    const id = rawSessionId(req);
    return id === undefined ? undefined : sessions.get(id);
  }

  function rawSessionId(req: http.IncomingMessage): string | undefined {
    const raw = req.headers["mcp-session-id"];
    const id = Array.isArray(raw) ? raw[0] : raw;
    return id ? id : undefined;
  }

  function isRegistered(transport: StreamableHTTPServerTransport): boolean {
    const id = transport.sessionId;
    if (id === undefined) return false;
    const s = sessions.get(id);
    return s !== undefined && s.transport === transport;
  }

  /** 每个会话的「最后活动」：TTL 与容量淘汰都依赖它刷新。 */
  function touch(transport: StreamableHTTPServerTransport): void {
    const id = transport.sessionId;
    if (id === undefined) return;
    const s = sessions.get(id);
    if (s === undefined) return;
    s.lastSeenAt = Date.now();
    s.lastUsedSeq = ++touchSeq;
  }

  /** 清掉超过 TTL 没活动的会话；返回清掉的个数。 */
  function evictIdle(now: number): number {
    let evicted = 0;
    for (const [id, s] of sessions) {
      if (now - s.lastSeenAt < ttlMs) continue;
      if (!sessions.delete(id)) continue;
      evicted++;
      deps.logger.info(`evict session=${id} reason=idle`);
      void closeQuietly(s.transport);
    }
    return evicted;
  }

  /** 最久未活动（lastUsedSeq 最小）的会话；序号单调递增，不会出现并列。 */
  function leastRecentlyUsed(): [string, Session] | undefined {
    let victim: [string, Session] | undefined;
    for (const entry of sessions) {
      if (victim === undefined || entry[1].lastUsedSeq < victim[1].lastUsedSeq) victim = entry;
    }
    return victim;
  }

  /** 为新会话腾位置：先按 TTL 清过期，仍满则淘汰最久未活动的。 */
  async function makeRoom(): Promise<void> {
    evictIdle(Date.now());
    while (sessions.size >= maxSessions) {
      const victim = leastRecentlyUsed();
      if (victim === undefined) return;
      const [id, s] = victim;
      if (!sessions.delete(id)) continue;
      deps.logger.info(`evict session=${id} reason=capacity`);
      await closeQuietly(s.transport);
    }
  }

  async function openSession(): Promise<StreamableHTTPServerTransport> {
    await makeRoom();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, { transport, lastSeenAt: Date.now(), lastUsedSeq: ++touchSeq });
        deps.logger.info(`mcp session ${sessionId} opened`);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id === undefined) return;
      if (sessions.delete(id)) deps.logger.info(`mcp session ${id} closed`);
    };
    // SDK 只在回调里给 Error（拿不到 HTTP 状态码），其中大量是正常 4xx 拒绝
    // （parse error / not acceptable / conflict / session not found），一律按 warn 记。
    transport.onerror = (e) => deps.logger.warn(`mcp transport error（含 SDK 正常拒绝）: ${e.message}`);
    await deps.createServer().connect(transport);
    return transport;
  }

  await new Promise<void>((resolve, reject) => {
    const onStartupError = (e: Error) => reject(e);
    server.once("error", onStartupError);
    server.listen(deps.port, host, () => {
      server.removeListener("error", onStartupError);
      // 运行期错误（如 EMFILE）不能变成无人监听的 'error' 事件把进程搞崩。
      server.on("error", (e) => deps.logger.error(`http server 错误: ${String(e)}`));
      resolve();
    });
  });

  // 客户端崩溃/断网时不会发 DELETE，会话只能靠空闲清扫回收。
  // unref()：绝不能因为「还有个清扫定时器」把宿主进程钉住不退。
  const sweepEveryMs = Math.min(MAX_SWEEP_INTERVAL_MS, Math.max(MIN_SWEEP_INTERVAL_MS, ttlMs));
  const sweeper = setInterval(() => {
    if (!closed) evictIdle(Date.now());
  }, sweepEveryMs);
  sweeper.unref();

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : deps.port;
  deps.logger.info(`http listening on ${host}:${actualPort} (ttl=${ttlMs}ms maxSessions=${maxSessions})`);

  return {
    port: actualPort,
    close: async () => {
      closed = true;
      clearInterval(sweeper);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // fetch 客户端会复用 keep-alive 连接，只 close() 会一直等它们断。
        server.closeIdleConnections();
        const force = setTimeout(() => server.closeAllConnections(), 1000);
        force.unref();
      });
      // 先快照：transport.close() 会触发 onclose 改 Map。
      const open = [...sessions.values()].map((s) => s.transport);
      sessions.clear();
      await Promise.all(open.map((t) => closeQuietly(t)));
      deps.logger.info("http closed");
    },
  };
}

async function closeQuietly(transport: StreamableHTTPServerTransport): Promise<void> {
  try {
    await transport.close();
  } catch (e) {
    // 已经在关/关不掉都不影响主流程
    void e;
  }
}

/**
 * initialize 判定：单条请求，或只有一条消息的批处理。
 * SDK 自己接受 `[initialize]`（messages.some + length<=1），若这里不认，
 * 客户端会在我们的 400「需要 session id」处被误导。
 */
function isInitializeBody(body: unknown): boolean {
  if (isInitializeRequest(body)) return true;
  return Array.isArray(body) && body.length === 1 && isInitializeRequest(body[0]);
}

/** 定长常量时间比较；长度不同直接判否（只泄漏长度，不泄漏内容）。 */
function tokenMatches(header: string, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  const actual = Buffer.from(header, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** 排空请求体，再把 JSON 交给 transport（避免二次读取已消费的流）。 */
async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new BridgeError("BAD_REQUEST", "JSON 解析失败");
  }
}

/**
 * 超限请求体：响应 413 后必须把连接关掉。
 * 不读 body 又保持 keep-alive，会让剩余字节留在连接上错位成下一个请求。
 */
function rejectTooLarge(req: http.IncomingMessage, res: http.ServerResponse): void {
  req.pause();
  sendJson(res, 413, { error: "payload too large" }, { connection: "close" });
  res.once("finish", () => req.socket?.destroy());
}

function drain(req: http.IncomingMessage): void {
  // 不排空请求体会让 keep-alive 连接上的后续请求错位。
  req.resume();
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extra: http.OutgoingHttpHeaders = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extra,
  });
  res.end(payload);
}
