import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { toErrorResult, type ToolResult } from "./read.ts";
import { BridgeError } from "../protocol/errors.ts";

/** 只读的开关视图（由 ToolSwitches 或测试假实现提供）。 */
export type SwitchView = { isEnabled(name: string): boolean };

/** 被禁用工具的统一返回：与 toErrorResult 同形。 */
export function toolDisabledResult(_name: string): ToolResult {
  return toErrorResult(new BridgeError("TOOL_DISABLED", "该工具已在 Thunderbird 选项页中被禁用"));
}

/**
 * 包装 `mcp.registerTool`：工具一律保持 SDK 层 enabled（否则 SDK 会把自己的
 * 纯文本 "Tool X disabled" 错误抛出来，而不是我们的结构化 TOOL_DISABLED），
 * 改在 handler 入口按当前快照判定。
 *
 * 判定发生在调用进入 handler 的那一刻：已经进入 handler 的调用不受之后
 * 开关变化影响（在飞调用跑完）。
 */
export function withGate(mcp: McpServer, switches: SwitchView): McpServer {
  return new Proxy(mcp, {
    get(target, prop) {
      if (prop === "registerTool") {
        return (name: string, config: unknown, cb: (...a: any[]) => any) =>
          (target.registerTool as any)(name, config, async (...args: any[]) => {
            if (!switches.isEnabled(name)) return toolDisabledResult(name);
            return cb(...args);
          });
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * 让 `tools/list` 只返回当前启用的工具。
 *
 * SDK 1.32 的 McpServer 没有公开的列表过滤钩子，只能捕获它注册在
 * `protocol._requestHandlers` 里的原 `tools/list` handler 再包一层。
 * 依赖由 tests/gating.test.ts（真实 SDK + InMemoryTransport）兜底：
 * SDK 升级导致内部结构变化时那里会红。
 */
export function installToolListFilter(mcp: McpServer, switches: SwitchView): void {
  const internals = mcp.server as any;
  const handlers = internals?._requestHandlers;
  const original = handlers?.get?.("tools/list");
  if (typeof original !== "function") {
    throw new Error("无法捕获 tools/list 原 handler（MCP SDK 内部结构可能已变化）");
  }
  internals.setRequestHandler(ListToolsRequestSchema, async (req: any, extra: any) => {
    const res = await original(req, extra);
    return {
      ...res,
      tools: (res?.tools ?? []).filter((t: any) => switches.isEnabled(t.name)),
    };
  });
}
