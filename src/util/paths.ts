import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../protocol/errors.ts";

function mkdirOrThrow(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new BridgeError("PERMISSION_DENIED", `落盘目录不可写: ${dir}`);
    }
    throw new BridgeError("BAD_REQUEST", `落盘目录无法创建: ${dir}`);
  }
}

/** 默认落盘根目录：`~/Downloads/tbmail-mcp`。 */
export const DEFAULT_SAVE_ROOT = path.join(os.homedir(), "Downloads", "tbmail-mcp");

/**
 * 把模型给的相对 save_dir 解析成 `allowedRoots` 内的绝对路径。
 * - 空/未给：返回首个允许根（并确保存在）
 * - 绝对路径、`..` 穿越、解析后不在任何允许根内：抛 BAD_REQUEST
 * - 合法相对子目录：mkdir -p 后返回绝对路径
 */
export function resolveSaveDir(
  requested?: string,
  allowedRoots: string[] = [DEFAULT_SAVE_ROOT],
): string {
  const roots = (allowedRoots.length > 0 ? allowedRoots : [DEFAULT_SAVE_ROOT]).map((r) => path.resolve(r));
  const primary = roots[0];

  if (requested === undefined || requested.trim() === "") {
    mkdirOrThrow(primary);
    return primary;
  }

  // 绝对路径、盘符相对路径（C:xxx）、UNC、以及含冒号的路径（NTFS ADS / 盘符）一律拒绝：
  // 前两类会逃出根目录，含冒号者会被 Windows 静默解释成别的东西。
  if (path.isAbsolute(requested) || path.parse(requested).root !== "" || requested.includes(":")) {
    throw new BridgeError("BAD_REQUEST", `save_dir 必须为相对路径: ${requested}`);
  }

  const abs = path.resolve(primary, requested);
  const inside = roots.some((r) => {
    const rel = path.relative(r, abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!inside) {
    throw new BridgeError("BAD_REQUEST", `save_dir 越界: ${requested}`);
  }

  mkdirOrThrow(abs);
  return abs;
}
