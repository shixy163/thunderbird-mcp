import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { resolveSaveDir } from "../src/util/paths.ts";

const root = path.join(os.homedir(), "Downloads", "tbmail-mcp");

test("默认落盘目录", () => {
  assert.equal(resolveSaveDir(undefined), root);
});

test("允许 root 内子目录", () => {
  assert.equal(resolveSaveDir("invoices"), path.join(root, "invoices"));
});

test("拒绝 ../ 穿越", () => {
  assert.throws(() => resolveSaveDir("../../Windows"), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝绝对路径", () => {
  assert.throws(() => resolveSaveDir("C:\\Windows"), (e: any) => e.code === "BAD_REQUEST");
});

// 以下 3 个用例超出 brief 清单：自证时发现盘符相对路径与 ADS 会被静默曲解，
// 以及 mkdir 失败会抛裸 fs 错误，故补上护栏。
test("拒绝盘符相对路径（C:xxx）", () => {
  assert.throws(() => resolveSaveDir("C:x"), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝含冒号的路径（NTFS ADS）", () => {
  assert.throws(() => resolveSaveDir("notes.txt:hidden"), (e: any) => e.code === "BAD_REQUEST");
});

test("建目录失败抛 BridgeError 而非裸 fs 错误", () => {
  const blocked = path.join(root, "blocked-by-file");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(blocked, "x");
  assert.throws(
    () => resolveSaveDir("blocked-by-file/sub"),
    (e: any) => e.name === "BridgeError" && e.code === "BAD_REQUEST",
  );
  fs.rmSync(blocked, { force: true });
});
