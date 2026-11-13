import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_NODE_MAJOR, checkTypeScriptSupport } from "../scripts/lib/node-guard.mjs";

const entryScripts = ["install.mjs", "uninstall.mjs", "check.mjs", "pack.mjs"];
const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");

// ---------------------------------------------------------------- 能力自检（纯函数）

test("checkTypeScriptSupport：Node 24 默认 strip ⇒ 可用", () => {
  const r = checkTypeScriptSupport({ features: { typescript: "strip" }, version: "24.11.1", execArgv: [] });
  assert.equal(r.ok, true);
  assert.equal(r.mode, "strip");
  assert.equal(r.guidance, "");
});

test("checkTypeScriptSupport：transform 模式同样可用", () => {
  const r = checkTypeScriptSupport({ features: { typescript: "transform" }, version: "22.18.0", execArgv: [] });
  assert.equal(r.ok, true);
});

test("checkTypeScriptSupport：Node 22 无 flag ⇒ 不可用，且指引写清「≥24 或 ≥22.6 加 flag」", () => {
  const r = checkTypeScriptSupport({ features: { typescript: false }, version: "22.11.0", execArgv: [] });
  assert.equal(r.ok, false);
  assert.equal(r.mode, false);
  assert.match(r.reason, /22\.11\.0/);
  assert.match(r.guidance, new RegExp(`Node ≥ ${MIN_NODE_MAJOR}`));
  assert.match(r.guidance, /--experimental-strip-types/);
  assert.match(r.guidance, /22\.6/);
  // 指引必须给出可直接复制的命令形态
  assert.match(r.guidance, /node --experimental-strip-types scripts\/install\.mjs/);
});

test("checkTypeScriptSupport：Node 22.6+ 带 flag ⇒ 可用（该版本不暴露 features.typescript）", () => {
  const r = checkTypeScriptSupport({
    features: {},
    version: "22.9.0",
    execArgv: ["--experimental-strip-types"],
  });
  assert.equal(r.ok, true);
  assert.match(r.reason, /--experimental-strip-types/);
});

test("checkTypeScriptSupport：flag 写在 NODE_OPTIONS 里也认", () => {
  const r = checkTypeScriptSupport({
    features: {},
    version: "22.7.0",
    execArgv: [],
    nodeOptions: "--enable-source-maps --experimental-strip-types",
  });
  assert.equal(r.ok, true);
});

test("checkTypeScriptSupport：Node < 22.6 即使带 flag 也不可用（flag 还不存在）", () => {
  const r = checkTypeScriptSupport({
    features: { typescript: false },
    version: "22.5.0",
    execArgv: ["--experimental-strip-types"],
  });
  assert.equal(r.ok, false);
  assert.match(r.guidance, /22\.6/);
});

test("checkTypeScriptSupport：版本号不可解析但用户显式给了 flag ⇒ 不拦", () => {
  const r = checkTypeScriptSupport({ features: {}, version: "unknown", execArgv: ["--experimental-strip-types"] });
  assert.equal(r.ok, true);
});

test("checkTypeScriptSupport：指引里的示例命令用真实脚本名", () => {
  const r = checkTypeScriptSupport({
    features: { typescript: false },
    version: "22.11.0",
    execArgv: [],
    script: "D:\\repo\\scripts\\uninstall.mjs",
  });
  assert.match(r.guidance, /--experimental-strip-types scripts\/uninstall\.mjs/);
});

// ---------------------------------------------------------------- 结构性护栏

test("四个入口脚本都在任何 .ts 导入之前执行能力自检", () => {
  for (const name of entryScripts) {
    const text = fs.readFileSync(path.join(scriptsDir, name), "utf8");
    const guard = text.indexOf("requireTypeScriptSupport()");
    assert.ok(guard >= 0, `${name} 没有调用 requireTypeScriptSupport()`);

    // 静态 import 会先于模块体求值 ⇒ 在旧 Node 上自检根本跑不到。
    const staticTsImport = /^\s*import\s[^;]*?from\s+"[^"]*\.ts"/m.exec(text);
    assert.equal(staticTsImport, null, `${name} 仍有静态 .ts import（自检会失效）`);

    // 动态导入必须排在自检之后
    for (const m of text.matchAll(/await import\("[^"]*\.ts"\)/g)) {
      assert.ok(m.index! > guard, `${name} 在自检之前就 import 了 .ts`);
    }
  }
});
