import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureToken, readToken } from "../src/bridge/token.ts";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-"));
}

function tmpFile(): string {
  return path.join(tmpDir(), "token");
}

test("ensureToken 生成 32 字节并写入 Bearer 前缀", () => {
  const f = tmpFile();
  const t = ensureToken(f);
  assert.match(t, TOKEN_RE);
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

// 已存在但内容不合规的 token 文件：ensureToken 必须重建，readToken 必须报错。
// 若不校验，stripBearer("") === "" 会让 Task 4 用空串做鉴权比对（空 Bearer 即通过）。
const BAD_TOKENS: Array<{ name: string; content: string }> = [
  { name: "空文件", content: "" },
  { name: "只有 Bearer 前缀", content: "Bearer" },
  { name: "长度 10 的垃圾", content: "Bearer 0123456789" },
  { name: "含空格的内容", content: `Bearer ${"a".repeat(20)} ${"b".repeat(22)}` },
];

for (const c of BAD_TOKENS) {
  test(`ensureToken 对「${c.name}」重新生成并覆盖`, () => {
    const f = tmpFile();
    fs.writeFileSync(f, c.content);
    const t = ensureToken(f);
    assert.match(t, TOKEN_RE);
    assert.equal(fs.readFileSync(f, "utf8"), `Bearer ${t}`);
    assert.equal(readToken(f), t);
  });

  test(`readToken 对「${c.name}」抛 PERMISSION_DENIED`, () => {
    const f = tmpFile();
    fs.writeFileSync(f, c.content);
    assert.throws(
      () => readToken(f),
      (e: any) => e.name === "BridgeError" && e.code === "PERMISSION_DENIED",
    );
  });
}

test("token 原子写入后目录内不残留 .tmp", () => {
  const dir = tmpDir();
  const f = path.join(dir, "token");

  ensureToken(f);
  assert.deepEqual(fs.readdirSync(dir), ["token"]);

  // 覆盖写（内容不合规触发重建）同样不得残留临时文件
  fs.writeFileSync(f, "");
  ensureToken(f);
  assert.deepEqual(fs.readdirSync(dir), ["token"]);
});

test("token 写失败抛 BridgeError 而非裸 fs 错误", () => {
  const dir = tmpDir();
  const blocker = path.join(dir, "blocked");
  fs.writeFileSync(blocker, "x");

  assert.throws(
    () => ensureToken(path.join(blocker, "token")),
    (e: any) => e.name === "BridgeError" && (e.code === "BAD_REQUEST" || e.code === "PERMISSION_DENIED"),
  );
});
