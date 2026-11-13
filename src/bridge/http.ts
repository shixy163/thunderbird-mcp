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
};

export type HttpHandle = { port: number; close: () => Promise<void> };

/** 请求体上限：本服务只收本机 JSON-RPC 小包，超限直接拒绝。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export async function startHttp(deps: HttpDeps): Promise<HttpHandle> {
  const host = deps.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new BridgeError("BAD_REQUEST", `host 只允许 127.0.0.1，收到 ${host}`);
  }

  /** sessionId -> transport；每个会话一个 transport，互不干扰。 */
  const sessions = new Map<string, StreamableHTTPServerTransport>();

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
      if (!known) {
        drain(req);
        sendJson(res, 404, { error: "session not found" });
        return;
      }
      await known.handleRequest(req, res);
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      const err = e instanceof BridgeError ? e : new BridgeError("BAD_REQUEST", "请求体读取失败");
      deps.logger.error(`400 ${method} ${pathname} ${err.message}`);
      drain(req);
      sendJson(res, 400, { error: "bad request" });
      return;
    }

    const headerSessionId = rawSessionId(req);
    const existing = headerSessionId === undefined ? undefined : sessions.get(headerSessionId);

    if (headerSessionId !== undefined && existing === undefined) {
      // 带了 id 却查不到：会话已因重启/超时消失，让客户端重新 initialize。
      deps.logger.info(`404 ${method} ${pathname} unknown-mcp-session-id`);
      drain(req);
      sendJson(res, 404, { error: "session not found" });
      return;
    }

    const isNewSession = existing === undefined;
    let transport: StreamableHTTPServerTransport;

    if (existing !== undefined) {
      transport = existing;
    } else {
      if (!isInitializeRequest(body)) {
        // 无 session id 又不是 initialize：客户端漏带 header，明确 400。
        deps.logger.error(`400 ${method} ${pathname} missing-mcp-session-id`);
        sendJson(res, 400, { error: "mcp-session-id required" });
        return;
      }
      transport = await openSession();
    }

    try {
      await transport.handleRequest(req, res, body);
    } finally {
      // initialize 被打回（坏版本/坏参数）时会话不会进 Map，transport 不能留着。
      if (isNewSession && !isRegistered(transport)) await transport.close();
    }
  }

  /** 只认 Map 里已有的会话；未知/缺失一律 undefined。 */
  function requestedSession(req: http.IncomingMessage): StreamableHTTPServerTransport | undefined {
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
    return id !== undefined && sessions.get(id) === transport;
  }

  async function openSession(): Promise<StreamableHTTPServerTransport> {
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, transport);
        deps.logger.info(`mcp session ${sessionId} opened`);
      },
    });
    // 不删就会随客户端重启无限堆积，且旧会话一直占着内存。
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id !== undefined && sessions.delete(id)) deps.logger.info(`mcp session ${id} closed`);
    };
    transport.onerror = (e) => deps.logger.error(`mcp transport 失败: ${e.message}`);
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

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : deps.port;
  deps.logger.info(`http listening on ${host}:${actualPort}`);

  return {
    port: actualPort,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // fetch 客户端会复用 keep-alive 连接，只 close() 会一直等它们断。
        server.closeIdleConnections();
        const force = setTimeout(() => server.closeAllConnections(), 1000);
        force.unref();
      });
      // 先快照：transport.close() 会触发 onclose 改 Map。
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(open.map((t) => t.close().catch(() => undefined)));
      deps.logger.info("http closed");
    },
  };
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
    if (size > MAX_BODY_BYTES) throw new BridgeError("BAD_REQUEST", "请求体过大");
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
