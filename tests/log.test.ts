import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileLogger } from "../src/bridge/log.ts";

function tmpLog(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-log-")), "bridge.log");
}

test("含换行的消息只占 1 行（防日志注入）", () => {
  const f = tmpLog();
  const logger = new FileLogger(f);
  logger.info("line1\r\nline2\nline3\rline4");

  const lines = fs.readFileSync(f, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[INFO\] line1 line2 line3 line4$/);
});

test("超过阈值轮转到 .1", () => {
  const f = tmpLog();
  const logger = new FileLogger(f, 100);
  for (let i = 0; i < 5; i++) logger.info(`msg-${i}`);

  assert.ok(fs.existsSync(`${f}.1`));
  assert.match(fs.readFileSync(`${f}.1`, "utf8"), /\[INFO\] msg-0/);
  assert.match(fs.readFileSync(f, "utf8"), /\[INFO\] msg-4/);
});
