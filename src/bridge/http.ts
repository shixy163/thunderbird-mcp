import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import type { FileLogger } from "./log.ts";

export type HttpDeps = {
  mcp: McpServer;
  /** 只用于 /healthz 报告连接状态，不暴露任何邮件内容。 */
  rpc: RpcClient;
  /**
   * 裸 token（不含 `Bearer `）。null 表示启动时没有可用凭据：
   * 此时所有 /mcp 请求一律 403，绝不退化成「无鉴权放行」。
   */
  token: string | null;
  port: number;
  /** 默认 127.0.0.1；不提供监听全部网卡的开关。 */
  host?: string;
  logger: FileLogger;
};

export type HttpHandle = { port: number; close: () => Promise<void> };

export async function startHttp(deps: HttpDeps): Promise<HttpHandle> {
  const host = deps.host ?? "127.0.0.1";
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await deps.mcp.connect(transport);

  const server = http.createServer((req, res) => {
    void handle(req, res);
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
    try {
      await transport.handleRequest(req, res);
    } catch (e) {
      deps.logger.error(`mcp handler 失败: ${String(e)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      else res.end();
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.port, host, () => {
      server.removeListener("error", reject);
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
      await transport.close();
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
