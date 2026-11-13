import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";

const INSTRUCTIONS =
  "操作本机 Thunderbird 邮件。写操作仅建草稿/移动/标记/删除（进回收站），不支持发信。";

/**
 * Task 4 只注册 `list_folders`；其余工具在 Task 6 的 `src/tools/**` 里加。
 * 失败一律转成结构化 JSON（ok:false + 错误码），让模型能据 code/retryable 决策。
 */
export function createBridgeServer(deps: { rpc: RpcClient }): McpServer {
  const mcp = new McpServer(
    { name: "thunderbird-mcp", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  mcp.registerTool(
    "list_folders",
    {
      title: "列出邮箱账户与文件夹",
      description: "返回 Thunderbird 中所有账户及其文件夹树（含未读数与总数）。",
      inputSchema: {
        account: z.string().optional().describe("账户 id 或名称；省略则返回全部"),
      },
    },
    async ({ account }) => {
      try {
        const data = await deps.rpc.request("accounts.list", { includeSubFolders: true, account });
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, accounts: data }) }] };
      } catch (e) {
        const err = toBridgeError(e);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                code: err.code,
                message: err.message,
                retryable: err.retryable,
              }),
            },
          ],
          isError: true,
        };
      }
    },
  );

  return mcp;
}

function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  return new BridgeError("INTERNAL", e instanceof Error ? e.message : String(e));
}
