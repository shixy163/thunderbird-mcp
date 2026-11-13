import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureToken, readToken } from "../src/bridge/token.ts";

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-")), "token");
}

test("ensureToken 生成 32 字节并写入 Bearer 前缀", () => {
  const f = tmpFile();
  const t = ensureToken(f);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.readFileSync(f, "utf8").trim(), `Bearer ${t}`);
});

test("ensureToken 幂等", () => {
  const f = tmpFile();
  assert.equal(ensureToken(f), ensureToken(f));
});

test("readToken 剥离 Bearer 前缀", () => {
  const f = tmpFile();
  const t = ensureToken(f);
  assert.equal(readToken(f), t);
});

test("readToken 文件缺失抛 PERMISSION_DENIED", () => {
  assert.throws(() => readToken(tmpFile() + "-missing"), (e: any) => e.code === "PERMISSION_DENIED");
});
