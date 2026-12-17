import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * 写 op 适配器的行为护栏（Task 8，node:vm 里跑真实 extension/*.js + 假 messenger）。
 *
 * 这里咬的是「扩展到底给 Thunderbird 传了什么」，三条核心：
 *  1) saveMessage 只以 draft 模式保存，details 被白名单化（不夹带 attachment 等未实现能力）；
 *  2) update 只透传调用方给的属性（补默认值会顺手改动 flagged/junk）；
 *  3) delete **只传一个参数**（第二个参数里带永久删除开关，传了就等于把不可恢复交给调用方）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

function loadExtension(overrides: Record<string, (...args: any[]) => any> = {}): {
  TBM: any;
  calls: Array<[string, any[]]>;
} {
  const calls: Array<[string, any[]]> = [];
  const record = (name: string, ret: (args: any[]) => any) =>
    async (...args: any[]) => {
      calls.push([name, args]);
      const custom = overrides[name];
      return custom ? custom(...args) : ret(args);
    };

  const messenger = {
    messages: {
      saveMessage: record("saveMessage", () => ({
        mode: "draft",
        messages: [{ id: "d1", folder: { path: "/Drafts", accountId: "acc-1" } }],
      })),
      update: record("update", () => undefined),
      move: record("move", () => undefined),
      delete: record("delete", () => undefined),
      tags: { list: async () => [] },
    },
  };

  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return { TBM: sandbox.TBM, calls };
}

async function invoke(op: string, args: any, overrides: Record<string, (...a: any[]) => any> = {}) {
  const { TBM, calls } = loadExtension(overrides);
  const res = await TBM.dispatch({ t: "req", id: "r1", op, args });
  return { res, calls };
}

/** vm 里创建的对象原型来自另一个 realm，deepEqual 前先归一化成纯 JSON。 */
function plain(v: any) {
  return JSON.parse(JSON.stringify(v));
}

function detail(ok = true, subject = "s") {
  return { to: [], cc: [], bcc: [], subject, plainTextBody: "hi", isPlainText: true };
}

// ---------- 没有发信能力 ----------

test("扩展注册表里的发信 op 只有 messages.sendMessage 一个", () => {
  const { TBM } = loadExtension();
  const ops = Object.keys(TBM.handlers);
  assert.ok(ops.length > 0);
  assert.deepEqual(
    ops.filter((op) => /send/i.test(op)),
    ["messages.sendMessage"],
  );
});

// ---------- saveMessage ----------

test("messages.saveMessage：只在 draft 模式下保存，并把 {mode, messages[]} 映射成草稿位置", async () => {
  const { res, calls } = await invoke("messages.saveMessage", { details: detail() });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.data), { mode: "draft", saved: 1, messages: [{ id: "d1", folderPath: "/Drafts" }] });

  const [name, [details, options]] = calls[0];
  assert.equal(name, "saveMessage");
  assert.deepEqual(plain(options), { mode: "draft" });
  assert.deepEqual(Object.keys(details).sort(), ["bcc", "cc", "isPlainText", "plainTextBody", "subject", "to"]);
});

test("messages.saveMessage：拒绝 template 模式（草稿被当模板打开是另一个语义）", async () => {
  const { res, calls } = await invoke("messages.saveMessage", {
    details: detail(),
    options: { mode: "template" },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "BAD_REQUEST");
  assert.deepEqual(calls, []);
});

test("messages.saveMessage：HTML 模式带 body、不带 plainTextBody", async () => {
  const { calls } = await invoke("messages.saveMessage", {
    details: { ...detail(), body: "<b>hi</b>", plainTextBody: undefined, isPlainText: false },
  });
  const details = calls[0][1][0];
  assert.equal(details.body, "<b>hi</b>");
  assert.equal(details.isPlainText, false);
  assert.equal("plainTextBody" in details, false);
});

test("messages.saveMessage：没给 isPlainText 时按 TB 的口径推断（有 body 就是 HTML）", async () => {
  const plain = await invoke("messages.saveMessage", {
    details: { subject: "s", plainTextBody: "x" },
  });
  assert.equal(plain.calls[0][1][0].isPlainText, true);

  const html = await invoke("messages.saveMessage", {
    details: { subject: "s", body: "<b>x</b>" },
  });
  assert.equal(html.calls[0][1][0].isPlainText, false);
});

test("messages.saveMessage：缺 subject、收件人不是字符串数组、带附件都直接拒（不交给 TB 抛难读的错）", async () => {
  for (const details of [
    { plainTextBody: "x", isPlainText: true },
    { ...detail(), to: ["a@b.c", ""] },
    { ...detail(), to: "a@b.c" },
    { ...detail(), attachments: [{ file: 1 }] },
  ]) {
    const { res, calls } = await invoke("messages.saveMessage", { details });
    assert.equal(res.ok, false, `${JSON.stringify(details)} 应被拒`);
    assert.equal(res.code, "BAD_REQUEST");
    assert.deepEqual(calls, [], "校验必须在调用 TB 之前完成");
  }
});

test("messages.saveMessage：TB 没回 messages[] 时映射成空列表（IMAP 分类晚于 resolve）", async () => {
  const { res } = await invoke("messages.saveMessage", { details: detail() }, {
    saveMessage: () => ({ mode: "draft", messages: [] }),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.data), { mode: "draft", saved: 0, messages: [] });
});

test("messages.saveMessage：TB 回包不合契约时报 INTERNAL，不当成功", async () => {
  const { res } = await invoke("messages.saveMessage", { details: detail() }, { saveMessage: () => "ok" });
  assert.equal(res.ok, false);
  assert.equal(res.code, "INTERNAL");
});

// ---------- update ----------

test("messages.update：单封更新，只透传调用方给的属性", async () => {
  const { res, calls } = await invoke("messages.update", { messageId: "m1", newProperties: { read: true } });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(calls), [["update", ["m1", { read: true }]]]);
});

test("messages.update：tags 原样透传 key 数组", async () => {
  const { calls } = await invoke("messages.update", { messageId: "m1", newProperties: { tags: ["$label1"] } });
  assert.deepEqual(plain(calls[0][1][1]), { tags: ["$label1"] });
});

test("messages.update：空属性、未知属性、错类型都拒（空调用等于假装改成功）", async () => {
  for (const newProperties of [{}, { new: true }, { read: "yes" }, { tags: ["", "$x"] }, { tags: "x" }, null]) {
    const { res, calls } = await invoke("messages.update", { messageId: "m1", newProperties });
    assert.equal(res.ok, false, `${JSON.stringify(newProperties)} 应被拒`);
    assert.equal(res.code, "BAD_REQUEST");
    assert.deepEqual(calls, []);
  }
});

test("messages.update：缺少 messageId 直接拒", async () => {
  const { res } = await invoke("messages.update", { newProperties: { read: true } });
  assert.equal(res.code, "BAD_REQUEST");
});

test("messages.update：TB 的「Message not found」翻成 MESSAGE_NOT_FOUND", async () => {
  const { res } = await invoke("messages.update", { messageId: "m9", newProperties: { read: true } }, {
    update: () => {
      throw new Error("Message not found: m9.");
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "MESSAGE_NOT_FOUND");
});

// ---------- move / delete ----------

test("messages.move：传 ids + folderId，不传第三个参数", async () => {
  const { res, calls } = await invoke("messages.move", { messageIds: ["1", "2"], folderId: "f-1" });
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [["move", [["1", "2"], "f-1"]]]);
});

test("messages.move：folderId 缺失/空白 → BAD_REQUEST，不盲发", async () => {
  for (const folderId of [undefined, "", "  "]) {
    const { res, calls } = await invoke("messages.move", { messageIds: ["1"], folderId });
    assert.equal(res.code, "BAD_REQUEST");
    assert.deepEqual(calls, []);
  }
});

test("messages.delete：只传一个参数（第二个参数里带永久删除开关）", async () => {
  const { res, calls } = await invoke("messages.delete", { messageIds: ["1", "2"] });
  assert.equal(res.ok, true);
  assert.deepEqual(calls, [["delete", [["1", "2"]]]]);
  assert.equal(calls[0][1].length, 1, "多传一个参数就等于给了永久删除的门");
});

test("messages.delete：即使调用方塞了 options 也不会透传", async () => {
  const { calls } = await invoke("messages.delete", {
    messageIds: ["1"],
    options: { deletePermanently: true },
  });
  assert.equal(calls[0][1].length, 1);
});

test("messages.move/delete：ids 为空或超 100 直接拒，且不调用 TB", async () => {
  for (const op of ["messages.move", "messages.delete"]) {
    const base = op === "messages.move" ? { folderId: "f-1" } : {};
    for (const messageIds of [[], Array.from({ length: 101 }, (_, i) => String(i)), ["1", ""], "1"]) {
      const { res, calls } = await invoke(op, { ...base, messageIds });
      assert.equal(res.ok, false, `${op} ${JSON.stringify(messageIds)} 应被拒`);
      assert.equal(res.code, "BAD_REQUEST");
      assert.deepEqual(calls, [], `${op} 的参数校验必须在调用 TB 之前`);
    }
  }
});

test("messages.delete：文件夹不允许删信时翻成 PERMISSION_DENIED", async () => {
  const { res } = await invoke("messages.delete", { messageIds: ["1"] }, {
    delete: () => {
      throw new Error(`Messages in "收件箱" cannot be deleted`);
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PERMISSION_DENIED");
});
