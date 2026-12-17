import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * 工具开关存储层（extension/storage.js）的行为护栏。
 * 事实源是 browser.storage.local["toolSwitches"]；读永远归一化成 11 个 boolean。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "storage.js"];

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

type Fake = {
  store: Record<string, any>;
  setCalls: Array<Record<string, any>>;
};

function loadStorage(initial: Record<string, any> = {}, opts: { getThrows?: boolean } = {}) {
  const fake: Fake = { store: { ...initial }, setCalls: [] };
  const local = {
    async get(key: string) {
      if (opts.getThrows) throw new Error("storage broken");
      return key in fake.store ? { [key]: fake.store[key] } : {};
    },
    async set(obj: Record<string, any>) {
      fake.setCalls.push(JSON.parse(JSON.stringify(obj)));
      Object.assign(fake.store, JSON.parse(JSON.stringify(obj)));
    },
  };
  const sandbox: any = { browser: { storage: { local } }, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return { TBM: sandbox.TBM, fake };
}

function plain(v: any) {
  return JSON.parse(JSON.stringify(v));
}

function defaults() {
  const out: Record<string, boolean> = {};
  for (const n of NAMES) out[n] = n !== "send_message";
  return out;
}

test("TOOL_NAMES 与宿主一致：11 个且默认 10 开 1 关", () => {
  const { TBM } = loadStorage();
  assert.deepEqual(plain(TBM.TOOL_NAMES), NAMES);
  assert.deepEqual(plain(TBM.DEFAULT_SWITCHES), defaults());
});

test("空存储 → read 返回默认 11 项", async () => {
  const { TBM } = loadStorage();
  assert.deepEqual(plain(await TBM.storage.read()), defaults());
});

test("部分存储 → 缺的补默认；未知键与非 boolean 被丢弃", async () => {
  const { TBM } = loadStorage({
    toolSwitches: { search_messages: false, send_message: "yes", unknown_tool: true },
  });
  const got = plain(await TBM.storage.read());
  assert.equal(got.search_messages, false);
  assert.equal(got.send_message, false, "非 boolean 视为无效，回落到默认");
  assert.equal("unknown_tool" in got, false);
  assert.deepEqual(Object.keys(got).sort(), [...NAMES].sort());
});

test("损坏的存储值（数组/null/字符串）→ 回默认", async () => {
  for (const bad of [[], null, "oops", 42]) {
    const { TBM } = loadStorage({ toolSwitches: bad });
    assert.deepEqual(plain(await TBM.storage.read()), defaults());
  }
});

test("存储读取抛异常 → 回默认（不把工具全关死）", async () => {
  const { TBM } = loadStorage({}, { getThrows: true });
  assert.deepEqual(plain(await TBM.storage.read()), defaults());
});

test("setToolSwitch 把完整对象写回同一键，并返回写入结果", async () => {
  const { TBM, fake } = loadStorage();
  const out = plain(await TBM.storage.setToolSwitch("send_message", true));
  assert.equal(out.send_message, true);
  assert.equal(fake.setCalls.length, 1);
  assert.deepEqual(Object.keys(fake.setCalls[0]), ["toolSwitches"]);
  assert.deepEqual(Object.keys(fake.setCalls[0].toolSwitches).sort(), [...NAMES].sort());
  assert.equal(fake.setCalls[0].toolSwitches.send_message, true);
});

test("setToolSwitch 拒绝未知工具名与非 boolean", async () => {
  const { TBM, fake } = loadStorage();
  await assert.rejects(
    () => TBM.storage.setToolSwitch("nope", true),
    (e: any) => e.code === "BAD_REQUEST",
  );
  await assert.rejects(
    () => TBM.storage.setToolSwitch("send_message", "true"),
    (e: any) => e.code === "BAD_REQUEST",
  );
  assert.equal(fake.setCalls.length, 0);
});

test("setAll(false)/setAll(true) 写完整对象", async () => {
  const { TBM, fake } = loadStorage();
  const off = plain(await TBM.storage.setAll(false));
  assert.deepEqual(off, Object.fromEntries(NAMES.map((n) => [n, false])));
  const on = plain(await TBM.storage.setAll(true));
  assert.deepEqual(on, Object.fromEntries(NAMES.map((n) => [n, true])));
  assert.equal(fake.setCalls.length, 2);
});

test("resetDefaults 恢复 10 开 1 关", async () => {
  const { TBM } = loadStorage();
  await TBM.storage.setAll(true);
  assert.deepEqual(plain(await TBM.storage.resetDefaults()), defaults());
});

test("read 返回副本：改返回值不影响后续读取", async () => {
  const { TBM } = loadStorage();
  const a = await TBM.storage.read();
  a.send_message = true;
  a.search_messages = false;
  const b = plain(await TBM.storage.read());
  assert.equal(b.send_message, false);
  assert.equal(b.search_messages, true);
});

test("rpc 层 settings.get 返回 {tools} 当前快照", async () => {
  const { TBM } = loadStorage({ toolSwitches: { ...defaults(), send_message: true } });
  const res = await TBM.dispatch({ t: "req", id: "r1", op: "settings.get", args: {} });
  assert.equal(res.ok, true);
  assert.equal(plain(res.data).tools.send_message, true);
  assert.equal(plain(res.data).tools.search_messages, true);
});
