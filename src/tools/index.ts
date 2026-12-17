import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import type { SendAuditEntry } from "../bridge/audit.ts";
import { registerAttachmentTool } from "./attachment.ts";
import { registerContactsTool } from "./contacts.ts";
import { withGate, type SwitchView } from "./gate.ts";
import { registerReadTools } from "./read.ts";
import { registerSendTool } from "./send.ts";
import { registerWriteTools } from "./write.ts";

/**
 * 工具注册总入口：`createBridgeServer` 每建一个 MCP 会话就调一次。
 *
 * 硬约束：这里（以及被它调用的任何东西）**不能有模块级可变状态**。
 * 每个会话一个 McpServer 实例，进程内可能同时存在多个会话；
 * 模块级状态会让会话之间互相串数据。
 *
 * `switches` 提供时所有工具经门控包装（handler 入口按当前快照判定）；
 * 未提供（仅单测便利）时视为全部启用。真实路径由 createBridgeServer 传入。
 */
export function registerAllTools(
  mcp: McpServer,
  rpc: RpcClient,
  deps: {
    saveRoot?: string;
    switches?: SwitchView;
    audit?: (e: SendAuditEntry) => void;
  } = {},
): void {
  const target = deps.switches ? withGate(mcp, deps.switches) : mcp;
  registerReadTools(target, rpc);
  // saveRoot 只在这一层往上传：附件是不可逆写入磁盘，测试/部署需要把根目录钉死
  registerAttachmentTool(target, rpc, deps.saveRoot ? { allowedRoots: [deps.saveRoot] } : {});
  registerContactsTool(target, rpc);
  // 写能力放在最后：读工具是主路径，写工具是少数场景；顺序只影响 tools/list 的展示顺序。
  registerWriteTools(target, rpc);
  registerSendTool(target, rpc, deps.audit ? { audit: deps.audit } : {});
}
