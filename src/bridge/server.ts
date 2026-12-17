import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import type { SendAuditEntry } from "./audit.ts";
import type { ToolSwitches } from "./settings.ts";
import { installToolListFilter } from "../tools/gate.ts";
import { registerAllTools } from "../tools/index.ts";

const INSTRUCTIONS =
  "操作本机 Thunderbird 邮件。写操作可建草稿/移动/标记/删除（进回收站）与直接发信（send_message，默认禁用）；" +
  "工具可在 Thunderbird 选项页被启用或禁用，被禁用的工具不会出现在 tools/list，直接调用返回 TOOL_DISABLED。" +
  "发信成功只表示已提交给 Thunderbird 发送流程（或排队进发件箱），不代表对方已收到。";

/**
 * 工具一律在 `src/tools/**` 里注册，本文件只负责装配 McpServer。
 * 失败一律转成结构化 JSON（ok:false + 错误码），由工具层统一处理。
 *
 * 注意：`registerAllTools` 必须在这里（工厂内）调用——每个 MCP 会话一个实例，
 * 放到模块顶层会让所有会话共享同一份注册结果。
 *
 * `switches` 是所有会话共享的宿主内存快照（只读视图）：列表过滤与 handler 门控
 * 都实时读它；它变化时通知本会话发送 notifications/tools/list_changed。
 */
export function createBridgeServer(deps: {
  rpc: RpcClient;
  switches?: ToolSwitches;
  audit?: (e: SendAuditEntry) => void;
}): McpServer {
  const mcp = new McpServer(
    { name: "thunderbird-mcp", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  const switches = deps.switches;
  registerAllTools(mcp, deps.rpc, {
    ...(switches ? { switches } : {}),
    ...(deps.audit ? { audit: deps.audit } : {}),
  });

  if (switches) {
    installToolListFilter(mcp, switches);
    const unsub = switches.onChange(() => {
      // 未连接时 SDK 内部会跳过；通知失败不影响快照状态
      void mcp.server.sendToolListChanged().catch(() => {});
    });
    mcp.server.onclose = () => unsub();
  }
  return mcp;
}
