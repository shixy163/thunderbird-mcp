/**
 * Windows 侧的系统交互（进程探测 + 注册表）。全部是薄封装，唯一目的是让三个脚本共用同一套语义。
 */
import { execFileSync } from "node:child_process";
import { parseRegDefaultValue } from "./tbmail.ts";

export type ProcessState = "running" | "stopped" | "unknown";

/**
 * Thunderbird 是否在运行。
 * 返回三态而不是布尔：探测失败（tasklist 不存在/被策略拦）时必须按「可能在运行」处理，
 * 否则会在 TB 运行时改写 prefs.js，被 TB 退出时整文件重写覆盖 —— 静默失效。
 */
export function detectThunderbird(): ProcessState {
  if (process.platform !== "win32") return "unknown";
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq thunderbird.exe", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    if (/thunderbird\.exe/i.test(out)) return "running";
    // tasklist 能正常回答（exit 0）且没有匹配行 ⇒ 确实没在跑
    return "stopped";
  } catch {
    return "unknown";
  }
}

export function regQueryDefault(key: string): string | null {
  try {
    const out = execFileSync("reg", ["query", key, "/ve"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    return parseRegDefaultValue(out);
  } catch {
    return null;
  }
}

export function regSetDefault(key: string, value: string): void {
  execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 15_000,
  });
}

/** 删除整个键（含默认值）。返回 false 表示该键本来就不存在。 */
export function regDeleteKey(key: string): boolean {
  try {
    execFileSync("reg", ["delete", key, "/f"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 15_000 });
    return true;
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? "");
    if (/unable to find|找不到/i.test(stderr)) return false;
    // 其它错误（权限）必须冒泡：静默当成功会让用户以为卸载干净了
    throw new Error(`reg delete 失败: ${stderr.trim() || String(e)}`);
  }
}
