import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { registerAllTools } from "../tools/index.ts";

const INSTRUCTIONS =
  "操作本机 Thunderbird 邮件。写操作仅建草稿/移动/标记/删除（进回收站），不支持发信。";

/**
 * 工具一律在 `src/tools/**` 里注册，本文件只负责装配 McpServer。
 * 失败一律转成结构化 JSON（ok:false + 错误码），由工具层统一处理。
 *
 * 注意：`registerAllTools` 必须在这里（工厂内）调用——每个 MCP 会话一个实例，
 * 放到模块顶层会让所有会话共享同一份注册结果。
 */
export function createBridgeServer(deps: { rpc: RpcClient }): McpServer {
  const mcp = new McpServer(
    { name: "thunderbird-mcp", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  registerAllTools(mcp, deps.rpc);
  return mcp;
}
