import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DEFAULT_SAVE_ROOT, resolveSaveDir } from "../src/util/paths.ts";

// 全部用例注入临时根，不写用户真实 ~/Downloads/tbmail-mcp。
function freshRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-save-"));
}

test("默认落盘目录", () => {
  const root = freshRoot();
  assert.equal(resolveSaveDir(undefined, [root]), root);
  assert.equal(DEFAULT_SAVE_ROOT, path.join(os.homedir(), "Downloads", "tbmail-mcp"));
});

test("允许 root 内子目录", () => {
  const root = freshRoot();
  assert.equal(resolveSaveDir("invoices", [root]), path.join(root, "invoices"));
});

test("拒绝 ../ 穿越", () => {
  const root = freshRoot();
  assert.throws(() => resolveSaveDir("../../Windows", [root]), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝绝对路径", () => {
  const root = freshRoot();
  assert.throws(() => resolveSaveDir("C:\\Windows", [root]), (e: any) => e.code === "BAD_REQUEST");
});

// 以下 3 个用例超出 brief 清单：自证时发现盘符相对路径与 ADS 会被静默曲解，
// 以及 mkdir 失败会抛裸 fs 错误，故补上护栏。
test("拒绝盘符相对路径（C:xxx）", () => {
  const root = freshRoot();
  assert.throws(() => resolveSaveDir("C:x", [root]), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝含冒号的路径（NTFS ADS）", () => {
  const root = freshRoot();
  assert.throws(() => resolveSaveDir("notes.txt:hidden", [root]), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝越界拼接（a/../../b）", () => {
  const root = freshRoot();
  assert.throws(() => resolveSaveDir("a/../../b", [root]), (e: any) => e.code === "BAD_REQUEST");
});

test("建目录失败抛 BridgeError 而非裸 fs 错误", () => {
  const root = freshRoot();
  const blocker = path.join(root, "blocked-by-file");
  fs.writeFileSync(blocker, "x");
  assert.throws(
    () => resolveSaveDir("blocked-by-file/sub", [root]),
    (e: any) => e.name === "BridgeError" && e.code === "BAD_REQUEST",
  );
});
