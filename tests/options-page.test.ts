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

// ---- 发信权限（OptionalOnlyPermission）流程：静态断言 + 行为用例 ----

test("options.js 通过 browser.permissions 申请/撤销 messages.send，manifest 归入 optional_permissions", () => {
  assert.match(js, /messages\.send/);
  assert.match(js, /permissions\.request/);
  assert.match(js, /permissions\.remove/);
  assert.match(js, /permissions\.contains/);
  assert.deepEqual(manifest.optional_permissions, ["messages.send"]);
  assert.ok(!(manifest.permissions || []).includes("messages.send"), "messages.send 不得出现在 permissions");
});

function setupOptions(opts: { sendGranted: boolean; initial?: Record<string, boolean>; hasPermission?: boolean }) {
  const store: Record<string, any> = {};
  if (opts.initial) store.toolSwitches = { ...opts.initial };
  const handlers: Record<string, Function> = {};
  const sendCb: any = {
    checked: false,
    getAttribute: () => "send_message",
    addEventListener: (ev: string, fn: Function) => {
      handlers["change:send_message"] = fn;
    },
  };
  const otherCb: any = {
    checked: true,
    getAttribute: () => "search_messages",
    addEventListener: (ev: string, fn: Function) => {
      handlers["change:search_messages"] = fn;
    },
  };
  const elements: Record<string, any> = {
    "send-perm-hint": { textContent: "", hidden: true },
    status: { textContent: "", classList: { add: () => {}, remove: () => {} } },
    "btn-all-on": {
      addEventListener: (_: string, fn: Function) => {
        handlers["click:all-on"] = fn;
      },
    },
    "btn-all-off": {
      addEventListener: (_: string, fn: Function) => {
        handlers["click:all-off"] = fn;
      },
    },
    "btn-reset": {
      addEventListener: (_: string, fn: Function) => {
        handlers["click:reset"] = fn;
      },
    },
  };
  const permissionCalls: string[] = [];
  let hasPerm = opts.hasPermission ?? opts.sendGranted;
  const sandbox: any = {
    document: {
      querySelectorAll: (sel: string) => (sel === "input[data-tool]" ? [sendCb, otherCb] : []),
      querySelector: () => null,
      getElementById: (id: string) => elements[id] ?? null,
      addEventListener: (ev: string, fn: Function) => {
        if (ev === "DOMContentLoaded") handlers.domready = fn;
      },
    },
    browser: {
      storage: {
        local: {
          get: async (k: string) => (k in store ? { [k]: store[k] } : {}),
          set: async (obj: any) => {
            Object.assign(store, obj);
          },
        },
      },
      permissions: {
        contains: async () => hasPerm,
        request: async () => {
          permissionCalls.push("request");
          if (opts.sendGranted) hasPerm = true;
          return opts.sendGranted;
        },
        remove: async () => {
          permissionCalls.push("remove");
          hasPerm = false;
          return true;
        },
      },
      runtime: { sendMessage: async () => ({ connected: true, version: "0.2.0" }) },
    },
    console,
  };
  vm.createContext(sandbox);
  for (const rel of ["rpc.js", "storage.js", "options.js"]) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  const ticks = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return {
    store,
    handlers,
    sendCb,
    otherCb,
    elements,
    permissionCalls,
    ticks,
    async start() {
      handlers.domready();
      await ticks();
    },
  };
}

test("勾选 send_message 但用户拒绝权限 → 保持关闭、回滚勾选并显示提示", async () => {
  const o = setupOptions({ sendGranted: false });
  await o.start();
  o.sendCb.checked = true;
  o.handlers["change:send_message"]();
  await o.ticks();
  assert.deepEqual(o.permissionCalls, ["request"]);
  assert.equal(o.store.toolSwitches.send_message, false);
  assert.equal(o.sendCb.checked, false);
  assert.equal(o.elements["send-perm-hint"].hidden, false);
  assert.match(o.elements["send-perm-hint"].textContent, /未授予发信权限/);
});

test("勾选 send_message 且用户授权 → 写入开关 true 并清空提示", async () => {
  const o = setupOptions({ sendGranted: true, hasPermission: false });
  await o.start();
  o.sendCb.checked = true;
  o.handlers["change:send_message"]();
  await o.ticks();
  assert.deepEqual(o.permissionCalls, ["request"]);
  assert.equal(o.store.toolSwitches.send_message, true);
  assert.equal(o.sendCb.checked, true);
  assert.equal(o.elements["send-perm-hint"].hidden, true);
});

test("取消勾选 send_message → 关开关并撤销 messages.send 权限", async () => {
  const o = setupOptions({
    sendGranted: true,
    hasPermission: true,
    initial: { send_message: true },
  });
  await o.start();
  assert.equal(o.sendCb.checked, true);
  o.sendCb.checked = false;
  o.handlers["change:send_message"]();
  await o.ticks();
  assert.equal(o.store.toolSwitches.send_message, false);
  assert.deepEqual(o.permissionCalls, ["remove"]);
});

test("全部启用被拒权 → 其余 10 个启用、send_message 保持关闭并提示", async () => {
  const o = setupOptions({ sendGranted: false });
  await o.start();
  o.handlers["click:all-on"]();
  await o.ticks();
  assert.deepEqual(o.permissionCalls, ["request"]);
  assert.equal(o.store.toolSwitches.send_message, false);
  for (const n of NAMES.filter((x) => x !== "send_message")) {
    assert.equal(o.store.toolSwitches[n], true, `${n} 应为 true`);
  }
  assert.match(o.elements["send-perm-hint"].textContent, /其余 10 个工具/);
});

test("启动对齐：旧数据 send_message=true 但权限不存在 → 回落 false", async () => {
  const o = setupOptions({
    sendGranted: false,
    hasPermission: false,
    initial: { send_message: true },
  });
  await o.start();
  assert.equal(o.store.toolSwitches.send_message, false);
  assert.equal(o.sendCb.checked, false);
});

test("恢复默认 / 全部停用 → 撤销 messages.send 权限", async () => {
  const a = setupOptions({ sendGranted: true, hasPermission: true, initial: { send_message: true } });
  await a.start();
  a.handlers["click:reset"]();
  await a.ticks();
  assert.equal(a.store.toolSwitches.send_message, false);
  assert.ok(a.permissionCalls.includes("remove"), "恢复默认应撤销权限");

  const b = setupOptions({ sendGranted: true, hasPermission: true, initial: { send_message: true } });
  await b.start();
  b.handlers["click:all-off"]();
  await b.ticks();
  assert.equal(b.store.toolSwitches.send_message, false);
  assert.ok(b.permissionCalls.includes("remove"), "全部停用应撤销权限");
});
