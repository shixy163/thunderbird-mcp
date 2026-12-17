import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * 选项页静态护栏：无内联脚本、11 个工具全覆盖、metadata 与 TOOL_NAMES 对齐、manifest 注册正确。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const html = fs.readFileSync(path.join(EXT_DIR, "options.html"), "utf8");
const js = fs.readFileSync(path.join(EXT_DIR, "options.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));

const NAMES = [
  "search_messages",
  "get_message",
  "get_attachment",
  "list_folders",
  "search_addressbook",
  "create_draft",
  "move_message",
  "mark_read",
  "set_tags",
  "delete_message",
  "send_message",
];

test("options.html 含全部 11 个 data-tool 勾选框，且每个都有 label/desc 占位", () => {
  const tools = [...html.matchAll(/data-tool="([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tools, NAMES);
  for (const name of NAMES) {
    assert.ok(html.includes(`data-label-for="${name}"`), `缺少 label 占位: ${name}`);
    assert.ok(html.includes(`data-desc-for="${name}"`), `缺少 desc 占位: ${name}`);
  }
});

test("options.html 无内联脚本，且只引用 options.css / storage.js / options.js", () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\bsrc="/, "每个 <script> 都必须有 src");
    assert.equal(body.trim(), "", "不得有内联脚本内容");
  }
  const srcs = scripts.map(([, attrs]) => attrs.match(/\bsrc="([^"]+)"/)![1]);
  assert.deepEqual(srcs, ["storage.js", "options.js"]);
  assert.match(html, /<link\s+rel="stylesheet"\s+href="options\.css"/);
  assert.ok(fs.existsSync(path.join(EXT_DIR, "options.css")));
});

test("options.html 含状态行与三个总按钮", () => {
  assert.match(html, /id="status"/);
  for (const id of ["btn-all-on", "btn-all-off", "btn-reset"]) {
    assert.ok(html.includes(`id="${id}"`), `缺少按钮 #${id}`);
  }
  assert.ok(html.includes("全部启用"));
  assert.ok(html.includes("全部停用"));
  assert.ok(html.includes("恢复默认"));
  assert.ok(html.includes("开启后 AI 可直接发出邮件"), "send_message 行需有风险提示");
});

test("options.js 的 TOOL_META 键集合 = TOOL_NAMES，且每项有非空 label/desc", () => {
  const sandbox: any = {
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: () => {},
    },
    browser: { runtime: { sendMessage: async () => ({ connected: false, version: "0" }) } },
    console,
  };
  vm.createContext(sandbox);
  for (const rel of ["rpc.js", "storage.js", "options.js"]) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  const meta = sandbox.TBM.OPTIONS_TOOL_META;
  assert.ok(meta && typeof meta === "object", "未找到 TBM.OPTIONS_TOOL_META");
  assert.deepEqual(Object.keys(meta), NAMES);
  for (const name of NAMES) {
    assert.equal(typeof meta[name].label, "string");
    assert.ok(meta[name].label.length > 0, `${name} label 为空`);
    assert.equal(typeof meta[name].desc, "string");
    assert.ok(meta[name].desc.length > 0, `${name} desc 为空`);
  }
});

test("options.js 直接写 storage（无保存按钮），状态查询走 runtime.sendMessage status", () => {
  assert.match(js, /TBM\.storage\.setToolSwitch/);
  assert.match(js, /TBM\.storage\.setAll\(true\)/);
  assert.match(js, /TBM\.storage\.setAll\(false\)/);
  assert.match(js, /TBM\.storage\.resetDefaults/);
  assert.match(js, /type:\s*"status"/);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*保存/, "不应存在「保存」按钮");
});

test("manifest 注册了 options_ui 且 options.html 存在", () => {
  assert.equal(manifest.options_ui?.page, "options.html");
  assert.equal(manifest.options_ui?.open_in_tab, false);
  assert.ok(fs.existsSync(path.join(EXT_DIR, "options.html")));
});
