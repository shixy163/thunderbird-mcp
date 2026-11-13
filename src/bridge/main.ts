import fs from "node:fs";
import path from "node:path";
import { encodeFrame, FrameDecoder, type Frame } from "../protocol/frames.ts";
import { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { DEFAULT_TOKEN_FILE, readToken } from "./token.ts";
import { FileLogger } from "./log.ts";
import { createBridgeServer } from "./server.ts";
import { startHttp, type HttpHandle } from "./http.ts";

/**
 * 宿主进程（Thunderbird native messaging host）。
 * stdin/stdout 是帧通道（Task 1 协议），HTTP 是给 MCP 客户端的面。
 * 三条不变量：只监听 127.0.0.1；/mcp 必须 Bearer；日志里永不出现 token。
 */

/** 15s 一次心跳；TBMAIL_HEARTBEAT_MS 只作测试缝隙（缺省仍是 15s）。 */
const HEARTBEAT_MS = positiveInt(process.env.TBMAIL_HEARTBEAT_MS) ?? 15_000;

function arg(name: string, dflt?: string): string | undefined {
  const flag = `--${name}`;
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const portFile = arg("port-file");
const logger = new FileLogger(arg("log-file"));
const rpc = new RpcClient((f) => writeOut(f));

let heartbeat: NodeJS.Timeout | undefined;
let http: HttpHandle | undefined;
let stopping = false;

/** stdout 一旦被对端关掉（EPIPE），不能让整个宿主炸掉。 */
function writeOut(f: Frame): void {
  try {
    process.stdout.write(encodeFrame(f));
  } catch (e) {
    logger.error(`写 stdout 失败: ${String(e)}`);
  }
}
process.stdout.on("error", (e) => logger.error(`stdout 异常: ${String(e)}`));

// ---- 扩展方向：帧解码 ----
const decoder = new FrameDecoder();
process.stdin.on("data", (chunk: Buffer) => {
  let frames: Frame[];
  try {
    frames = decoder.push(chunk);
  } catch (e) {
    logger.error(`坏帧: ${String(e)}`);
    return;
  }
  for (const f of frames) {
    if (f.t === "hello") {
      rpc.setConnected(true);
      logger.info(`extension connected v${f.extensionVersion}`);
    } else if (f.t === "ping") {
      writeOut({ t: "pong" });
    } else if (f.t === "pong") {
      // 心跳回执，正常
    } else {
      rpc.feed(f);
    }
  }
});

process.stdin.on("end", () => void shutdown("stdin end"));
process.stdin.on("close", () => void shutdown("stdin close"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function shutdown(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info(`shutting down: ${reason}`);
  if (heartbeat) clearInterval(heartbeat);
  rpc.setConnected(false);
  try {
    await http?.close();
  } catch (e) {
    logger.error(`关闭 HTTP 失败: ${String(e)}`);
  }
  process.exit(0);
}

// ---- MCP 方向：token -> server -> http ----
const port = parsePort(arg("port", "8765"));
if (port === null) {
  logger.error(`--port 非法: ${arg("port")}`);
  process.exit(1);
}

const token = loadToken(arg("token-file"));
const mcp = createBridgeServer({ rpc });
try {
  http = await startHttp({ mcp, rpc, token, port, logger });
} catch (e) {
  logger.error(`HTTP 启动失败(port=${port}): ${String(e)}`);
  process.exit(1);
}

if (portFile) {
  try {
    fs.mkdirSync(path.dirname(portFile), { recursive: true });
    fs.writeFileSync(portFile, String(http.port), "utf8");
  } catch (e) {
    logger.error(`port 文件写入失败: ${String(e)}`);
    process.exit(1);
  }
}

heartbeat = setInterval(() => writeOut({ t: "ping" }), HEARTBEAT_MS);
heartbeat.unref();

/**
 * 读不到/读不合法 token 时不退出：HTTP 照常监听，但 /mcp 全部 403（见 http.ts）。
 * 这样运维能看到 /healthz 与日志，同时绝不存在「无凭据放行」的窗口。
 */
function loadToken(file: string | undefined): string | null {
  const target = file ?? DEFAULT_TOKEN_FILE;
  try {
    return readToken(target);
  } catch (e) {
    const code = e instanceof BridgeError ? e.code : "INTERNAL";
    logger.error(`token 不可用(${code})，/mcp 将全部返回 403: ${target}`);
    return null;
  }
}

function positiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parsePort(raw: string | undefined): number | null {
  if (raw === undefined) return 8765;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}
