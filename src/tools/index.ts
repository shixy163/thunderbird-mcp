import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { registerReadTools } from "./read.ts";

/**
 * 工具注册总入口：`createBridgeServer` 每建一个 MCP 会话就调一次。
 *
 * 硬约束：这里（以及被它调用的任何东西）**不能有模块级可变状态**。
 * 每个会话一个 McpServer 实例，进程内可能同时存在多个会话；
 * 模块级状态会让会话之间互相串数据。
 */
export function registerAllTools(mcp: McpServer, rpc: RpcClient, _deps: { saveRoot?: string } = {}): void {
  registerReadTools(mcp, rpc);
  // Task 7/8 在这里追加附件与写操作工具（写工具会用到 deps.saveRoot）。
}
