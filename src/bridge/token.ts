import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../protocol/errors.ts";

/** 扩展 <-> 宿主共享的状态目录，权限与日志都落在这里。 */
export const STATE_DIR = path.join(os.homedir(), ".tbmail-mcp");
export const DEFAULT_TOKEN_FILE = path.join(STATE_DIR, "token");

/** 32 字节 base64url 的固定形状；不满足者一律视为不可用 token。 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * 读取可用 token；文件不存在、为空、半截、含非法字符时一律重新生成并原子覆盖。
 * 返回值是裸 token（不含 `Bearer `）。
 */
export function ensureToken(file: string = DEFAULT_TOKEN_FILE): string {
  const raw = readFileIfExists(file);
  if (raw !== undefined) {
    const candidate = stripBearer(raw);
    if (TOKEN_PATTERN.test(candidate)) return candidate;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  writeTokenAtomically(file, token);
  return token;
}

/**
 * 读取 token 文件并剥离 `Bearer ` 前缀。
 * 文件不可读、或内容不符合 token 形状，一律抛 PERMISSION_DENIED——
 * 绝不允许把空串/垃圾串当成合法凭据交出去。
 */
export function readToken(file: string = DEFAULT_TOKEN_FILE): string {
  const raw = readFileIfExists(file);
  if (raw === undefined) {
    throw new BridgeError("PERMISSION_DENIED", `token 文件不可读: ${file}`);
  }
  const token = stripBearer(raw);
  if (!TOKEN_PATTERN.test(token)) {
    throw new BridgeError("PERMISSION_DENIED", `token 文件内容非法: ${file}`);
  }
  return token;
}

function stripBearer(s: string): string {
  return s.trim().replace(/^Bearer\s+/i, "").trim();
}

/** 文件不存在返回 undefined；其余 I/O 失败归一化为 BridgeError。 */
function readFileIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (fsErrorCode(e) === "ENOENT") return undefined;
    throw toBridgeError(e, `token 文件不可读: ${file}`, "PERMISSION_DENIED");
  }
}

/**
 * 同目录 `.tmp` + rename：避免断电/崩溃留下半截 token 文件。
 * 失败时清理临时文件，并把 fs 错误归一化成 BridgeError。
 */
function writeTokenAtomically(file: string, token: string): void {
  const dir = path.dirname(file);
  mkdirOrThrow(dir);

  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `Bearer ${token}`, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理失败不得掩盖原始错误
    }
    throw toBridgeError(e, `token 文件不可写: ${file}`, "BAD_REQUEST");
  }
}

function mkdirOrThrow(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw toBridgeError(e, `token 目录不可写: ${dir}`, "BAD_REQUEST");
  }
}

function fsErrorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

function toBridgeError(
  e: unknown,
  message: string,
  fallback: "BAD_REQUEST" | "PERMISSION_DENIED",
): BridgeError {
  if (e instanceof BridgeError) return e;
  const code = fsErrorCode(e);
  if (code === "EACCES" || code === "EPERM") return new BridgeError("PERMISSION_DENIED", message);
  return new BridgeError(fallback, message);
}
