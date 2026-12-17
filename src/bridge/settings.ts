import type { RpcClient } from "../protocol/rpc.ts";

/** 全部工具名（读 / 写 / 发送顺序），与扩展 TBM.TOOL_NAMES 一致。 */
export const TOOL_NAMES = [
  "search_messages",
  "get_message",
  "get_attachment",
  "list_folders",
  "search_addressbook",
  "create_draft",
  "move_message",
  "mark_read",
  "set_tags",
  "delete_message",
  "send_message",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** 默认开关：既有 10 个工具开启，send_message 默认禁用。 */
export const DEFAULT_SWITCHES: Readonly<Record<ToolName, boolean>> = Object.fromEntries(
  TOOL_NAMES.map((n) => [n, n !== "send_message"]),
) as Record<ToolName, boolean>;

/**
 * 规范化扩展发来的快照 `{ tools: { <tool>: boolean } }`。
 * 要求 11 个键全是 boolean；多余键忽略；任一不满足返回 null。
 */
export function parseToolsSnapshot(input: unknown): Record<ToolName, boolean> | null {
  if (typeof input !== "object" || input === null) return null;
  const tools = (input as { tools?: unknown }).tools;
  if (typeof tools !== "object" || tools === null || Array.isArray(tools)) return null;
  const src = tools as Record<string, unknown>;
  const out = {} as Record<ToolName, boolean>;
  for (const n of TOOL_NAMES) {
    const v = src[n];
    if (typeof v !== "boolean") return null;
    out[n] = v;
  }
  return out;
}

/**
 * 宿主内存中的工具开关快照。
 * 唯一真相源在扩展 storage.local；这里只是只读副本。
 * 快照未加载前 fail-closed：所有工具视为禁用。
 */
export class ToolSwitches {
  #snapshot: Record<ToolName, boolean> | null = null;
  #listeners = new Set<() => void>();

  get loaded(): boolean {
    return this.#snapshot !== null;
  }

  isEnabled(name: string): boolean {
    if (this.#snapshot === null) return false;
    return (this.#snapshot as Record<string, boolean>)[name] === true;
  }

  snapshot(): Readonly<Record<ToolName, boolean>> {
    return this.#snapshot ? { ...this.#snapshot } : (Object.fromEntries(TOOL_NAMES.map((n) => [n, false])) as Record<ToolName, boolean>);
  }

  /** 应用一份快照（来自 settings.get 或 settings.changed）。非法输入不改变任何状态。 */
  apply(input: unknown): { accepted: boolean; changed: boolean } {
    const next = parseToolsSnapshot(input);
    if (next === null) return { accepted: false, changed: false };
    const prev = this.#snapshot;
    const changed = prev === null || TOOL_NAMES.some((n) => prev[n] !== next[n]);
    this.#snapshot = next;
    if (changed) {
      for (const cb of [...this.#listeners]) {
        try {
          cb();
        } catch {
          // 监听器异常不影响其它订阅者与状态
        }
      }
    }
    return { accepted: true, changed };
  }

  onChange(cb: () => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }
}

export interface SettingsLog {
  info(m: string): void;
  warn(m: string): void;
}

/**
 * 启动 / 重连时向扩展拉取全量开关快照。
 * 失败重试一次；仍失败则 warn 并返回 false（保持当前状态——首次即 fail-closed）。
 */
export async function loadSettings(
  rpc: Pick<RpcClient, "request">,
  switches: ToolSwitches,
  log: SettingsLog,
  opts: { retryDelayMs?: number } = {},
): Promise<boolean> {
  const retryDelayMs = opts.retryDelayMs ?? 1000;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await rpc.request("settings.get", {}, 10_000);
      if (switches.apply(res).accepted) return true;
      lastError = "settings.get 返回的快照形态非法";
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  log.warn(`settings.get 失败（已重试一次）：${lastError}`);
  return false;
}
