import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../protocol/errors.ts";

/** 扩展 <-> 宿主共享的状态目录，权限与日志都落在这里。 */
export const STATE_DIR = path.join(os.homedir(), ".tbmail-mcp");
export const DEFAULT_TOKEN_FILE = path.join(STATE_DIR, "token");

/**
 * 读取已有 token；不存在则生成 32 字节随机数并以 base64url 落盘。
 * 文件内容格式固定为 `Bearer <token>`，返回值是裸 token（不含前缀）。
 */
export function ensureToken(file: string = DEFAULT_TOKEN_FILE): string {
  if (fs.existsSync(file)) return stripBearer(fs.readFileSync(file, "utf8"));
  const token = crypto.randomBytes(32).toString("base64url");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `Bearer ${token}`, { mode: 0o600 });
  return token;
}

/** 读取 token 文件并剥离 `Bearer ` 前缀；读不到一律报 PERMISSION_DENIED。 */
export function readToken(file: string = DEFAULT_TOKEN_FILE): string {
  try {
    return stripBearer(fs.readFileSync(file, "utf8"));
  } catch {
    throw new BridgeError("PERMISSION_DENIED", `token 文件不可读: ${file}`);
  }
}

function stripBearer(s: string): string {
  return s.trim().replace(/^Bearer\s+/i, "").trim();
}
