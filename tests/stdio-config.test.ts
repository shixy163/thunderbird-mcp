import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_URL, loadConfig } from "../src/stdio/config.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 配置层只做三件事：URL 取值/校验、token 文件取值、把错误归一到 BridgeError。
 * 这里全部走临时 token 文件，绝不读真实 `~/.tbmail-mcp/token`（机器状态无关）。
 */
function tokenFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-stdio-"));
  const f = path.join(dir, "token");
  fs.writeFileSync(f, content);
  return f;
}

const AUTH = `Bearer ${"a".repeat(43)}`;

test("默认读 token 文件与默认 URL", () => {
  const t = tokenFile(AUTH);
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t });
  assert.equal(c.url.href, DEFAULT_URL);
  assert.equal(c.url.href, "http://127.0.0.1:8765/mcp");
  // 传给远端的必须是完整头值（含 Bearer 前缀），不是裸 token
  assert.match(c.token, /^Bearer [A-Za-z0-9_-]{43}$/);
  assert.equal(c.token, AUTH);
});

test("token 文件里没有 Bearer 前缀时也补齐", () => {
  const t = tokenFile("a".repeat(43));
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t });
  assert.equal(c.token, AUTH);
});

test("token 文件末尾换行被裁掉，不会带进 Authorization 头", () => {
  const t = tokenFile(`${AUTH}\r\n`);
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t });
  assert.equal(c.token, AUTH);
});

test("env 覆盖 URL", () => {
  const t = tokenFile(`Bearer ${"b".repeat(43)}`);
  const c = loadConfig({
    ...process.env,
    TBMAIL_TOKEN_FILE: t,
    TBMAIL_BRIDGE_URL: "http://127.0.0.1:9999/custom",
  });
  assert.equal(c.url.href, "http://127.0.0.1:9999/custom");
});

test("URL 经 URL 规范化（大小写/默认端口）", () => {
  const t = tokenFile(`Bearer ${"b".repeat(43)}`);
  const c = loadConfig({
    ...process.env,
    TBMAIL_TOKEN_FILE: t,
    TBMAIL_BRIDGE_URL: "HTTP://127.0.0.1:8765/mcp",
  });
  assert.equal(c.url.href, "http://127.0.0.1:8765/mcp");
});

test("token 缺失抛 PERMISSION_DENIED", () => {
  assert.throws(
    () => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: "/nope/token" }),
    (e: unknown) => e instanceof BridgeError && e.code === "PERMISSION_DENIED",
  );
});

test("token 格式非法抛 PERMISSION_DENIED", () => {
  const t = tokenFile("Bearer short");
  assert.throws(
    () => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t }),
    (e: unknown) => e instanceof BridgeError && e.code === "PERMISSION_DENIED",
  );
});

test("URL 非法抛 BAD_REQUEST", () => {
  const t = tokenFile(AUTH);
  assert.throws(
    () => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t, TBMAIL_BRIDGE_URL: "not a url" }),
    (e: unknown) => e instanceof BridgeError && e.code === "BAD_REQUEST",
  );
});

test("非 http(s) 协议抛 BAD_REQUEST", () => {
  const t = tokenFile(AUTH);
  assert.throws(
    () => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t, TBMAIL_BRIDGE_URL: "file:///etc/passwd" }),
    (e: unknown) => e instanceof BridgeError && e.code === "BAD_REQUEST",
  );
});

test("指向真实 token 文件路径被记录在配置里（供报错指引）", () => {
  const t = tokenFile(AUTH);
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t });
  assert.equal(c.tokenFile, t);
});
