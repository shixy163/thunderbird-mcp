import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../protocol/errors.ts";

/**
 * 目录的真实路径。优先 `native`（Windows 上才能正确展开 8.3 短名与大小写变体），
 * 失败再退回普通实现（某些文件系统/网络盘上 native 会报 ENOTSUP）。
 * 实在解析不出来就返回 null，由调用方决定怎么处理——绝不在这里静默当成「没越界」。
 */
function realpathOrNull(dir: string): string | null {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    try {
      return fs.realpathSync(dir);
    } catch {
      return null;
    }
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 落盘目录必须**真实**位于某个允许根内。
 *
 * 词法 containment 只拦得住 `..`/绝对路径/ADS，拦不住「允许根内预置的 symlink 目录」：
 * `mkdirOrThrow` 对已存在的 symlink dir 会静默通过，随后写入经链接落到根外。
 * 所以创建之后再 realpath 一次，用真实路径重新判定。返回真实路径本身。
 */
function assertInsideRealRoots(roots: string[], dir: string, requested: string): string {
  const dirReal = realpathOrNull(dir);
  if (dirReal === null) {
    throw new BridgeError("BAD_REQUEST", `落盘目录无法解析真实路径: ${requested}`);
  }
  const inside = roots.some((r) => {
    // 根可能尚未存在（多根场景），解析不出来就按词法比；能解析的一律按真实路径比。
    const rootReal = realpathOrNull(r) ?? r;
    return isInside(rootReal, dirReal);
  });
  if (!inside) {
    throw new BridgeError("BAD_REQUEST", `save_dir 越界（符号链接指向允许根之外）: ${requested}`);
  }
  return dirReal;
}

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
 * - 合法相对子目录：mkdir -p 后返回**真实路径**（realpath）
 * - 解析后（含 symlink 解析）不在任何允许根内：抛 BAD_REQUEST
 */
export function resolveSaveDir(
  requested?: string,
  allowedRoots: string[] = [DEFAULT_SAVE_ROOT],
): string {
  const roots = (allowedRoots.length > 0 ? allowedRoots : [DEFAULT_SAVE_ROOT]).map((r) => path.resolve(r));
  const primary = roots[0];

  if (requested === undefined || requested.trim() === "") {
    mkdirOrThrow(primary);
    return assertInsideRealRoots(roots, primary, requested ?? "");
  }

  // 绝对路径、盘符相对路径（C:xxx）、UNC、以及含冒号的路径（NTFS ADS / 盘符）一律拒绝：
  // 前两类会逃出根目录，含冒号者会被 Windows 静默解释成别的东西。
  if (path.isAbsolute(requested) || path.parse(requested).root !== "" || requested.includes(":")) {
    throw new BridgeError("BAD_REQUEST", `save_dir 必须为相对路径: ${requested}`);
  }

  const abs = path.resolve(primary, requested);
  const inside = roots.some((r) => isInside(r, abs));
  if (!inside) {
    throw new BridgeError("BAD_REQUEST", `save_dir 越界: ${requested}`);
  }

  mkdirOrThrow(abs);
  // 词法通过 ≠ 真实通过：根内预置的 symlink/junction 会在这里被拦下。
  return assertInsideRealRoots(roots, abs, requested);
}
