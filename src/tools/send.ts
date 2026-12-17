import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { appendSendAudit, type SendAuditEntry } from "../bridge/audit.ts";
import { toErrorResult, type ToolResult } from "./read.ts";

/** 单封邮件最多地址数（to + cc + bcc 合计）。 */
export const MAX_SEND_ADDRESSES = 100;
const SEND_TIMEOUT_MS = 60_000;

export const sendMessageSchema = {
  to: z.array(z.string().min(1)).min(1).describe("收件人地址列表（必填，至少 1 个）"),
  cc: z.array(z.string().min(1)).optional().describe("抄送地址列表（可选）"),
  bcc: z.array(z.string().min(1)).optional().describe("密送地址列表（可选）"),
  subject: z.string().describe("邮件主题（必填，允许空串）"),
  body: z.string().describe("邮件正文（必填）"),
  is_html: z.boolean().optional().describe("正文是否为 HTML，默认 false（纯文本）"),
};

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function registerSendTool(
  mcp: McpServer,
  rpc: RpcClient,
  deps: { audit?: (e: SendAuditEntry) => void } = {},
): void {
  const audit = deps.audit ?? appendSendAudit;
  mcp.registerTool(
    "send_message",
    {
      title: "发送邮件（直接发出）",
      description:
        "直接发送一封邮件（不弹撰写窗口、不经过草稿箱）。成功只表示邮件已提交给 Thunderbird 发送流程" +
        "（在线：已提交发送；离线：已排队进入发件箱），不代表对方已收到。" +
        "返回 delivered: \"submitted\" 表示已提交发送，\"queued\" 表示已排队进发件箱（请告知用户尚未发出）。" +
        "仅支持默认身份发送，不支持附件。",
      inputSchema: sendMessageSchema,
    },
    async (args) => {
      const a = args as {
        to: string[];
        cc?: string[];
        bcc?: string[];
        subject: string;
        body: string;
        is_html?: boolean;
      };
      const to = a.to;
      const cc = a.cc ?? [];
      const bcc = a.bcc ?? [];
      const isHtml = a.is_html ?? false;
      const base = { to, cc, bcc, subject: a.subject, body_chars: a.body.length };

      try {
        if (to.length + cc.length + bcc.length > MAX_SEND_ADDRESSES) {
          throw new BridgeError("BAD_REQUEST", `收件人总数（to+cc+bcc）最多 ${MAX_SEND_ADDRESSES} 个`);
        }
        const raw = (await rpc.request(
          "messages.sendMessage",
          { to, cc, bcc, subject: a.subject, body: a.body, is_html: isHtml },
          SEND_TIMEOUT_MS,
        )) as { delivered?: unknown; queued_to_outbox?: unknown; message_id?: unknown };
        const delivered = raw?.delivered === "queued" ? "queued" : "submitted";
        const queued = delivered === "queued";
        const out: Record<string, unknown> = { ok: true, delivered, queued_to_outbox: queued };
        if (raw?.message_id !== undefined) out.message_id = raw.message_id;
        try {
          audit({ ts: new Date().toISOString(), tool: "send_message", ...base, ok: true, delivered });
        } catch {
          // 审计异常不影响结果
        }
        return okResult(out);
      } catch (e) {
        const code = e instanceof BridgeError ? e.code : "INTERNAL";
        try {
          audit({ ts: new Date().toISOString(), tool: "send_message", ...base, ok: false, code });
        } catch {
          // 审计异常不影响结果
        }
        return toErrorResult(e);
      }
    },
  );
}
