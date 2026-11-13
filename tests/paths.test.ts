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

test("root 内已存在的子目录：返回真实路径（realpath），不破坏自动创建", () => {
  const root = freshRoot();
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  assert.equal(resolveSaveDir("sub", [root]), fs.realpathSync.native(sub));
  assert.equal(resolveSaveDir("sub/deeper", [root]), fs.realpathSync.native(path.join(sub, "deeper")));
  assert.ok(fs.statSync(path.join(sub, "deeper")).isDirectory(), "相对子目录仍应自动创建");
});

// 词法 containment 拦不住「根内预置的 symlink 目录」：mkdir 会静默通过，写入经链接落到根外。
// Windows 下用 junction（普通用户可建，无需管理员）；建不出来就跳过并写明原因。
test("拒绝 root 内指向根外的符号链接目录（realpath containment）", (t) => {
  const root = freshRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-outside-"));
  const link = path.join(root, "link");
  try {
    fs.symlinkSync(outside, link, "junction");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    fs.rmSync(outside, { recursive: true, force: true });
    t.skip(`本机无权创建 junction（${code}），跳过符号链接逃逸用例`);
    return;
  }
  try {
    assert.throws(
      () => resolveSaveDir("link", [root]),
      (e: any) => e.name === "BridgeError" && e.code === "BAD_REQUEST",
      "根内 symlink 指向根外时必须 BAD_REQUEST，不能静默写入根外",
    );
    assert.throws(
      () => resolveSaveDir("link/sub", [root]),
      (e: any) => e.name === "BridgeError" && e.code === "BAD_REQUEST",
      "经 symlink 继续下探同样必须被拦下",
    );
  } finally {
    try {
      fs.rmdirSync(link);
    } catch {
      // 已是普通目录/已不存在都不影响清理
    }
    fs.rmSync(outside, { recursive: true, force: true });
  }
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
