import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./token.ts";

/**
 * 发送审计日志：每次 send_message 成功或失败都追加一行 JSON。
 * - 只记元信息（收件人、主题、正文字数），绝不记正文；
 * - 单文件，超过阈值轮转为 `.1`；
 * - 写盘失败一律吞掉，不得影响发信主流程。
 */
export type SendAuditEntry = {
  ts: string;
  tool: "send_message";
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body_chars: number;
  ok: boolean;
  code?: string;
  delivered?: "submitted" | "queued";
};

export const DEFAULT_SEND_AUDIT_FILE = path.join(STATE_DIR, "send-audit.log");
export const DEFAULT_SEND_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function flatten(s: string): string {
  return s.replace(/[\r\n]+/g, " ");
}

export function appendSendAudit(
  entry: SendAuditEntry,
  opts: { file?: string; maxBytes?: number } = {},
): void {
  const file = opts.file ?? DEFAULT_SEND_AUDIT_FILE;
  const maxBytes = opts.maxBytes ?? DEFAULT_SEND_AUDIT_MAX_BYTES;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
      fs.copyFileSync(file, `${file}.1`);
      fs.writeFileSync(file, "");
    }
    const line = JSON.stringify({ ...entry, subject: flatten(entry.subject) });
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // 审计失败不得影响发信结果
  }
}
