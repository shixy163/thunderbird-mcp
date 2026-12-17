import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendSendAudit, type SendAuditEntry } from "../src/bridge/audit.ts";

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-audit-")), "send-audit.log");
}

function entry(over: Partial<SendAuditEntry> = {}): SendAuditEntry {
  return {
    ts: "2026-12-17T10:00:00.000Z",
    tool: "send_message",
    to: ["a@example.com"],
    cc: [],
    bcc: [],
    subject: "hi",
    body_chars: 12,
    ok: true,
    delivered: "submitted",
    ...over,
  };
}

test("写出一条 JSON 行，字段齐全且不含正文", () => {
  const f = tmpFile();
  appendSendAudit(entry({ to: ["a@example.com", "b@example.com"], cc: ["c@example.com"], bcc: [] }), { file: f });
  const lines = fs.readFileSync(f, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const obj = JSON.parse(lines[0]);
  assert.deepEqual(obj, {
    ts: "2026-12-17T10:00:00.000Z",
    tool: "send_message",
    to: ["a@example.com", "b@example.com"],
    cc: ["c@example.com"],
    bcc: [],
    subject: "hi",
    body_chars: 12,
    ok: true,
    delivered: "submitted",
  });
  assert.equal("body" in obj, false);
});

test("subject 里的换行被压平，仍是单行", () => {
  const f = tmpFile();
  appendSendAudit(entry({ subject: "line1\r\nline2\nline3" }), { file: f });
  const lines = fs.readFileSync(f, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).subject, "line1 line2 line3");
});

test("失败条目带上 code，无 delivered", () => {
  const f = tmpFile();
  const e = entry({ ok: false, code: "BAD_REQUEST" });
  delete e.delivered;
  appendSendAudit(e, { file: f });
  const obj = JSON.parse(fs.readFileSync(f, "utf8").trim());
  assert.equal(obj.ok, false);
  assert.equal(obj.code, "BAD_REQUEST");
  assert.equal("delivered" in obj, false);
});

test("超过阈值轮转到 .1", () => {
  const f = tmpFile();
  for (let i = 0; i < 6; i++) appendSendAudit(entry({ subject: `msg-${i}` }), { file: f, maxBytes: 200 });
  assert.ok(fs.existsSync(`${f}.1`));
  const cur = fs.readFileSync(f, "utf8");
  assert.match(cur, /msg-5/);
  assert.ok(cur.length <= 400, "轮转后当前文件不应无限增长");
  assert.doesNotMatch(fs.readFileSync(`${f}.1`, "utf8"), /msg-5/);
});
