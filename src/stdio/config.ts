import { DEFAULT_TOKEN_FILE, readToken } from "../bridge/token.ts";
import { BridgeError } from "../protocol/errors.ts";

/** 宿主默认监听面（见 src/bridge/http.ts 的 parsePort 默认值）。 */
export const DEFAULT_URL = "http://127.0.0.1:8765/mcp";

export type StdioConfig = {
  /** 远端 streamable HTTP 端点。 */
  url: URL;
  /** 完整 Authorization 头值，含 `Bearer ` 前缀（远端就是这么校验的）。 */
  token: string;
  /** 实际读取的 token 文件路径，只用于把报错指引写到正确位置。 */
  tokenFile: string;
};

/**
 * 解析 stdio 入口的配置。
 *
 * 失败一律抛 BridgeError：调用方（main）只负责把这一个错误翻译成 stderr 文案 + exit 1。
 * token 只接受合法形状——空串/半截文件绝不能被当成凭据发出去。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): StdioConfig {
  const tokenFile = nonEmpty(env.TBMAIL_TOKEN_FILE) ?? DEFAULT_TOKEN_FILE;
  // readToken 负责剥离前缀并校验 43 字符形状；这里再补回 `Bearer `，因为远端比的是完整头值。
  const token = `Bearer ${readToken(tokenFile)}`;
  const url = parseUrl(nonEmpty(env.TBMAIL_BRIDGE_URL) ?? DEFAULT_URL);
  return { url, token, tokenFile };
}

function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BridgeError("BAD_REQUEST", `TBMAIL_BRIDGE_URL 不是合法 URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    // 只做本机回环转发；file:/ws: 之类一律拒绝，避免把 token 发到预期之外的地方。
    throw new BridgeError("BAD_REQUEST", `TBMAIL_BRIDGE_URL 只支持 http/https: ${raw}`);
  }
  return url;
}

function nonEmpty(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}
