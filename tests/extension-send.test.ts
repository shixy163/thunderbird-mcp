import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * 扩展侧 sendMessage 适配器的行为护栏（node:vm 里跑真实 extension/*.js + 假 messenger）。
 * 咬的是「传给 TB 的 details/options 长什么样」「返回值怎么映射」「自校验是否挡住脏入参」。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/messages.js"];

function loadExtension(
  overrides: { sendMessage?: (...args: any[]) => any; tags?: () => any; missingSendMessage?: boolean } = {},
) {
  const calls: Array<[string, any[]]> = [];
  const messages: any = {
    tags: { list: overrides.tags ?? (async () => []) },
  };
  // 真实 TB：messages.send 是可选权限，未授权时连 sendMessage 方法都不存在
  if (!overrides.missingSendMessage) {
    messages.sendMessage = async (...args: any[]) => {
      calls.push(["sendMessage", args]);
      if (overrides.sendMessage) return overrides.sendMessage(...args);
      return { mode: "sendNow", headerMessageId: "<h1@example.com>", messages: [{ id: 101 }] };
    };
  }
  const messenger = { messages };
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return { TBM: sandbox.TBM, calls };
}

async function invoke(args: any, overrides: Parameters<typeof loadExtension>[0] = {}) {
  const { TBM, calls } = loadExtension(overrides);
  const res = await TBM.dispatch({ t: "req", id: "r1", op: "messages.sendMessage", args });
  return { res, calls };
}

function plain(v: any) {
  return JSON.parse(JSON.stringify(v));
}

test("纯文本发送：details 用 plainTextBody + isPlainText:true，不传 cc/bcc", async () => {
  const { res, calls } = await invoke({ to: ["a@example.com"], subject: "hi", body: "hello" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(plain(res.data), {
    delivered: "submitted",
    queued_to_outbox: false,
    message_id: "<h1@example.com>",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "sendMessage");
  assert.equal(calls[0][1].length, 1, "只传 details，不传 options（让 TB 按在线/离线选 mode）");
  assert.deepEqual(plain(calls[0][1][0]), {
    to: ["a@example.com"],
    subject: "hi",
    plainTextBody: "hello",
    isPlainText: true,
  });
});

test("HTML 发送 + cc/bcc 透传：details 用 body + isPlainText:false", async () => {
  const { res, calls } = await invoke({
    to: ["a@example.com"],
    cc: ["c@example.com"],
    bcc: ["b@example.com"],
    subject: "",
    body: "<b>hi</b>",
    is_html: true,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(calls[0][1][0]), {
    to: ["a@example.com"],
    cc: ["c@example.com"],
    bcc: ["b@example.com"],
    subject: "",
    body: "<b>hi</b>",
    isPlainText: false,
  });
});

test("离线：mode=sendLater → delivered=queued，message_id 取 messages[0].id", async () => {
  const { res } = await invoke(
    { to: ["a@example.com"], subject: "s", body: "b" },
    { sendMessage: () => ({ mode: "sendLater", messages: [{ id: 42 }] }) },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.data), { delivered: "queued", queued_to_outbox: true, message_id: 42 });
});

test("返回值缺 mode（契约已变）→ INTERNAL", async () => {
  const { res } = await invoke({ to: ["a@example.com"], subject: "s", body: "b" }, { sendMessage: () => ({}) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "INTERNAL");
});

test("入参校验：空 to / 缺 to / 非数组 → BAD_REQUEST 且不调 sendMessage", async () => {
  for (const bad of [{ subject: "s", body: "b" }, { to: [], subject: "s", body: "b" }, { to: "a@x", subject: "s", body: "b" }]) {
    const { res, calls } = await invoke(bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.code, "BAD_REQUEST", JSON.stringify(bad));
    assert.equal(calls.length, 0);
  }
});

test("入参校验：总地址数 >100 → BAD_REQUEST；恰好 100 允许", async () => {
  const many = Array.from({ length: 100 }, (_, i) => `u${i}@example.com`);
  const over = await invoke({ to: many, cc: ["x@example.com"], subject: "s", body: "b" });
  assert.equal(over.res.ok, false);
  assert.equal(over.res.code, "BAD_REQUEST");
  assert.equal(over.calls.length, 0);

  const exact = await invoke({ to: many, subject: "s", body: "b" });
  assert.equal(exact.res.ok, true);
});

test("入参校验：主题/地址含换行、未知字段、body 非字符串 → BAD_REQUEST", async () => {
  const cases = [
    { to: ["a@example.com"], subject: "a\nb", body: "b" },
    { to: ["a@example.com\r\nBcc: x@y"], subject: "s", body: "b" },
    { to: ["a@example.com"], subject: "s", body: "b", attachments: [] },
    { to: ["a@example.com"], subject: "s", body: 123 },
    { to: ["a@example.com"], subject: "s", body: "b", is_html: "yes" },
  ];
  for (const bad of cases) {
    const { res, calls } = await invoke(bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(res.code, "BAD_REQUEST", JSON.stringify(bad));
    assert.equal(calls.length, 0);
  }
});

test("TB 抛「收件人必填」→ BAD_REQUEST；其他错误原样归 INTERNAL", async () => {
  const noRecipients = await invoke(
    { to: ["a@example.com"], subject: "s", body: "b" },
    {
      sendMessage: () => {
        throw new Error("messages.sendMessage failed: One of details.newsgroups, details.to, details.cc or details.bcc is required.");
      },
    },
  );
  assert.equal(noRecipients.res.ok, false);
  assert.equal(noRecipients.res.code, "BAD_REQUEST");

  const other = await invoke(
    { to: ["a@example.com"], subject: "s", body: "b" },
    {
      sendMessage: () => {
        throw new Error("messages.sendMessage failed: boom");
      },
    },
  );
  assert.equal(other.res.ok, false);
  assert.equal(other.res.code, "INTERNAL");
});

test("未授予可选权限 messages.send（sendMessage 方法不存在）→ PERMISSION_DENIED，不误报 INTERNAL", async () => {
  const { res, calls } = await invoke(
    { to: ["a@example.com"], subject: "s", body: "b" },
    { missingSendMessage: true },
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, "PERMISSION_DENIED");
  assert.match(res.message, /选项页/);
  assert.equal(calls.length, 0);
});
