import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * messages 适配器的行为护栏（node:vm 里执行真实 extension/*.js + 假 messenger）。
 *
 * 覆盖 Task 6 的两个高风险点：
 *  1) `messages.query` 绝不能带 returnMessageListId（那会让 TB 返回裸 id 而不是消息页）；
 *  2) `messages.getFull` 必须自己补头部信息（getFull 的返回值里没有 subject/author/date）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

function loadExtension(messenger: any): any {
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return sandbox.TBM;
}

function header(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: `s-${id}`,
    author: `a <a${id}@example.com>`,
    date: new Date("2026-01-01T00:00:00Z"),
    read: true,
    flagged: false,
    tags: [],
    size: 42,
    folder: { path: "/INBOX", accountId: "acc-1" },
    ...extra,
  };
}

// ---------- messages.query ----------

test("messages.query: 透传 queryInfo + messagesPerPage，且绝不出现 returnMessageListId", async () => {
  const seen: any[] = [];
  const page = { id: "L1", messages: [header("1"), header("2")] };
  const TBM = loadExtension({
    messages: {
      query: async (info: any) => {
        seen.push(info);
        return page;
      },
    },
  });

  const out = await TBM.messages.query({ queryInfo: { subject: "发票", folderId: "f1" }, limit: 25 });
  assert.equal(seen.length, 1);
  assert.deepEqual({ ...seen[0] }, { subject: "发票", folderId: "f1", messagesPerPage: 25 });
  assert.equal("returnMessageListId" in seen[0], false, "该选项会让 TB 只回一个字符串 id");
  assert.equal(out.listId, "L1");
  assert.deepEqual(
    Array.from(out.messages, (m: any) => m.id),
    ["1", "2"],
  );
});

test("messages.query: TB 回 id=null 时 listId 归一化成 null（列表取尽的信号）", async () => {
  const TBM = loadExtension({ messages: { query: async () => ({ id: null, messages: [header("1")] }) } });
  const out = await TBM.messages.query({ queryInfo: {} });
  assert.equal(out.listId, null);
  assert.equal(out.messages.length, 1);
});

test("messages.query: 不传 limit 时不覆盖调用方的 messagesPerPage", async () => {
  const seen: any[] = [];
  const TBM = loadExtension({ messages: { query: async (info: any) => (seen.push(info), { messages: [] }) } });
  await TBM.messages.query({ queryInfo: { messagesPerPage: 7 } });
  assert.equal(seen[0].messagesPerPage, 7);
});

// ---------- messages.continueList ----------

test("messages.continueList: 把 listId 传给 TB，返回下一页与新的 listId", async () => {
  const seen: string[] = [];
  const TBM = loadExtension({
    messages: {
      continueList: async (id: string) => {
        seen.push(id);
        return { id: null, messages: [header("3")] };
      },
    },
  });
  const out = await TBM.messages.continueList({ listId: "L1" });
  assert.deepEqual(seen, ["L1"]);
  assert.equal(out.listId, null);
  assert.equal(out.messages[0].id, "3");
});

test("messages.continueList: 缺 listId 时不打扰 TB，直接回空页", async () => {
  let called = 0;
  const TBM = loadExtension({
    messages: {
      continueList: async () => {
        called++;
        return { messages: [] };
      },
    },
  });
  const out = await TBM.messages.continueList({});
  assert.equal(called, 0);
  assert.deepEqual(Array.from(out.messages), []);
});

test("messages.continueList: 「No message list for id」当成结束信号（空页），其它错误照抛", async () => {
  const TBM = loadExtension({
    messages: {
      continueList: async (id: string) => {
        if (id === "gone") throw new Error("No message list for id gone. Have you reached the end of a list?");
        throw new Error("网络断了");
      },
    },
  });
  const ended = await TBM.messages.continueList({ listId: "gone" });
  assert.equal(ended.listId, null);
  assert.deepEqual(Array.from(ended.messages), []);

  await assert.rejects(
    () => TBM.messages.continueList({ listId: "boom" }),
    /网络断了/,
  );
});

// ---------- messages.abortList ----------

test("messages.abortList: 把 listId 交给 TB，成功回 {aborted:true}", async () => {
  const seen: string[] = [];
  const TBM = loadExtension({
    messages: {
      abortList: async (id: string) => {
        seen.push(id);
      },
    },
  });
  assert.deepEqual({ ...(await TBM.messages.abortList({ listId: "L1" })) }, { aborted: true });
  assert.deepEqual(seen, ["L1"]);
});

test("messages.abortList: listId 缺失/空串时不打扰 TB（幂等成功）", async () => {
  let called = 0;
  const TBM = loadExtension({
    messages: {
      abortList: async () => {
        called++;
      },
    },
  });
  assert.equal((await TBM.messages.abortList({})).aborted, false);
  assert.equal((await TBM.messages.abortList({ listId: "" })).aborted, false);
  assert.equal(called, 0);
});

test("messages.abortList: TB 抛错（list 已被删/已取尽）也当幂等成功，不向外抛", async () => {
  const TBM = loadExtension({
    messages: {
      abortList: async (id: string) => {
        throw new Error(`No message list for id ${id}. Have you reached the end of a list?`);
      },
    },
  });
  const out = await TBM.messages.abortList({ listId: "gone" });
  assert.equal(out.aborted, false);
  assert.equal("error" in out, false, "不要把 TB 的原始错误扩散成不可幂等的失败");
});

test("messages.abortList: 老 TB 没有该 API 时不报错（清理是可选能力）", async () => {
  const TBM = loadExtension({ messages: {} });
  assert.equal((await TBM.messages.abortList({ listId: "L1" })).aborted, false);
});

// ---------- messages.getFull ----------

/** 真实形态的 MIME 树：根是 message/rfc822（partName ""），下面才是真正的部件。 */
function mimeTree({ html = false, attachments = [] as any[] }: { html?: boolean; attachments?: any[] } = {}) {
  const bodyParts = [
    {
      contentType: "text/plain",
      partName: "1.1",
      body: "纯文本正文",
      headers: { "content-type": ["text/plain"] },
    },
  ];
  if (html) {
    bodyParts.push({
      contentType: "text/html",
      partName: "1.2",
      body: "<p>HTML 正文</p>",
      headers: { "content-type": ["text/html"] },
    });
  }
  return {
    contentType: "message/rfc822",
    partName: "",
    size: 900,
    decryptionStatus: "none",
    headers: { subject: ["主题"], from: ["a <a@example.com>"] },
    parts: [
      {
        contentType: "multipart/mixed",
        partName: "1",
        size: 800,
        parts: [
          { contentType: "multipart/alternative", partName: "1.1", parts: bodyParts },
          ...attachments,
        ],
      },
    ],
  };
}

function fullMessenger(tree: any, headerExtra: Record<string, unknown> = {}) {
  const calls: any[] = [];
  const messenger = {
    messages: {
      get: async (id: string) => (calls.push(["get", id]), header(id, headerExtra)),
      getFull: async (id: string, options: any) => (calls.push(["getFull", id, options]), tree),
    },
  };
  return { messenger, calls };
}

test("messages.getFull: 把 messages.get 的头部和 MIME 树合并（getFull 本身没有 subject/author/date）", async () => {
  const { messenger, calls } = fullMessenger(mimeTree({ html: true }));
  const TBM = loadExtension(messenger);
  const out = await TBM.messages.getFull({ messageId: "m1" });

  assert.deepEqual(
    calls.map((c) => c[0]),
    ["get", "getFull"],
  );
  assert.equal(out.id, "m1");
  assert.equal(out.subject, "s-m1");
  assert.equal(out.author, "a <am1@example.com>");
  assert.equal(out.folder.path, "/INBOX");
  // text/plain 优先于 text/html
  assert.equal(out.contentType, "text/plain");
  assert.equal(out.body, "纯文本正文");
  assert.deepEqual(Array.from(out.attachments), []);
});

test("messages.getFull: 只有 HTML 正文时选出 text/html（转纯文本由宿主负责）", async () => {
  const tree = mimeTree();
  tree.parts[0].parts[0].parts = [tree.parts[0].parts[0].parts[0]];
  tree.parts[0].parts[0].parts[0].contentType = "text/html";
  tree.parts[0].parts[0].parts[0].body = "<p>只有 HTML</p>";
  const { messenger } = fullMessenger(tree);
  const TBM = loadExtension(messenger);
  const out = await TBM.messages.getFull({ messageId: "m1" });
  assert.equal(out.contentType, "text/html");
  assert.equal(out.body, "<p>只有 HTML</p>");
});

test("messages.getFull: 附件只取元信息，不把附件正文当正文", async () => {
  const tree = mimeTree({
    attachments: [
      {
        contentType: "application/pdf",
        partName: "2",
        name: "发票.pdf",
        size: 1234,
        headers: { "content-type": ["application/pdf"] },
      },
      {
        // 带 name 的 text/plain 是「作为附件发送的 txt」，body 不应被当成正文
        contentType: "text/plain",
        partName: "3",
        name: "备注.txt",
        size: 20,
        body: "这是附件里的文字",
        headers: { "content-type": ["text/plain"] },
      },
    ],
  });
  const { messenger } = fullMessenger(tree);
  const TBM = loadExtension(messenger);
  const out = await TBM.messages.getFull({ messageId: "m1" });
  assert.equal(out.body, "纯文本正文");
  assert.deepEqual(Array.from(out.attachments, (a: any) => [a.name, a.partName, a.contentType, a.size]), [
    ["发票.pdf", "2", "application/pdf", 1234],
    ["备注.txt", "3", "text/plain", 20],
  ]);
});

test("messages.getFull: 邮件不存在 → MESSAGE_NOT_FOUND；读失败等其它错误保持原样", async () => {
  const missing = loadExtension({
    messages: {
      get: async () => {
        throw new Error("Message not found: m9.");
      },
      getFull: async () => mimeTree(),
    },
  });
  await assert.rejects(
    () => missing.messages.getFull({ messageId: "m9" }),
    (e: any) => e.code === "MESSAGE_NOT_FOUND",
  );

  const broken = loadExtension({
    messages: {
      get: async () => header("m1"),
      getFull: async () => {
        throw new Error("Error reading message m1");
      },
    },
  });
  await assert.rejects(() => broken.messages.getFull({ messageId: "m1" }), /Error reading message/);
});

test("messages.getFull: 缺 messageId → BAD_REQUEST，不打 TB", async () => {
  const { messenger, calls } = fullMessenger(mimeTree());
  const TBM = loadExtension(messenger);
  await assert.rejects(() => TBM.messages.getFull({}), (e: any) => e.code === "BAD_REQUEST");
  assert.deepEqual(calls, []);
});

test("messages.getFull: 解密失败（parts 为空）时给空正文，不报错", async () => {
  const TBM = loadExtension({
    messages: {
      get: async () => header("m1"),
      getFull: async () => ({ contentType: "message/rfc822", partName: "", decryptionStatus: "fail", parts: [] }),
    },
  });
  const out = await TBM.messages.getFull({ messageId: "m1" });
  assert.equal(out.body, "");
  assert.equal(out.contentType, "text/plain");
  assert.equal(out.decryptionStatus, "fail");
});

// ---------- messages.tags.list ----------

test("messages.tags.list: 优先用 tags.list", async () => {
  const TBM = loadExtension({
    messages: {
      tags: { list: async () => [{ key: "important", tag: "重要", color: "#FF0000", ordinal: "1" }] },
      listTags: async () => [{ key: "old", tag: "老接口", color: "#000000" }],
    },
  });
  const out = await TBM.messages.tagsList({});
  // vm 里造的对象原型来自另一个 realm，逐字段比，别跟 deepEqual 的原型检查较劲
  assert.equal(out.length, 1);
  assert.deepEqual(
    { key: out[0].key, tag: out[0].tag, color: out[0].color, ordinal: out[0].ordinal },
    { key: "important", tag: "重要", color: "#FF0000", ordinal: "1" },
  );
});

test("messages.tags.list: manifest 没申请 messagesTagsList 时退到 MV2 的 listTags", async () => {
  const TBM = loadExtension({
    messages: {
      tags: {
        list: async () => {
          throw new Error("Permission denied");
        },
      },
      listTags: async () => [{ key: "todo", tag: "待办", color: "#00FF00" }],
    },
  });
  const out = await TBM.messages.tagsList({});
  assert.deepEqual(Array.from(out, (t: any) => t.key), ["todo"]);
});

test("messages.tags.list: 两条路都不可用 → PERMISSION_DENIED", async () => {
  const TBM = loadExtension({ messages: { tags: { list: async () => [] } } });
  const out = await TBM.messages.tagsList({});
  assert.deepEqual(Array.from(out), []);

  const none = loadExtension({ messages: {} });
  await assert.rejects(
    () => none.messages.tagsList({}),
    (e: any) => e.code === "PERMISSION_DENIED",
  );
});

// ---------- 占位与派发 ----------

test("读 op / 附件 op / 写 op 都已接线（写 op 不再说「尚未实现」）", async () => {
  const { messenger } = fullMessenger(mimeTree());
  (messenger.messages as any).query = async () => ({ id: null, messages: [header("1")] });
  const TBM = loadExtension(messenger);

  const res = await TBM.dispatch({ t: "req", id: "r1", op: "messages.query", args: { queryInfo: {} } });
  assert.equal(res.ok, true);
  assert.equal(res.data.messages.length, 1);

  // Task 7 把附件取回到了真实实现：参数不全就应该是参数错，而不是「尚未实现」
  for (const op of ["messages.getAttachmentFile", "attachment.chunk"]) {
    const r = await TBM.dispatch({ t: "req", id: "r-att", op, args: {} });
    assert.equal(r.ok, false, `${op} 应拒绝空参数`);
    assert.equal(r.code, "BAD_REQUEST");
    assert.doesNotMatch(r.message, /尚未实现/);
  }

  // Task 8 把四个写 op 换成了真实实现：空参数是参数错，不是「尚未实现」
  for (const op of ["messages.update", "messages.move", "messages.delete", "messages.saveMessage"]) {
    const r = await TBM.dispatch({ t: "req", id: "r2", op, args: {} });
    assert.equal(r.ok, false, `${op} 应拒绝空参数`);
    assert.equal(r.code, "BAD_REQUEST");
    assert.doesNotMatch(r.message, /尚未实现/);
  }

  // 占位只剩 listAttachments
  const r = await TBM.dispatch({ t: "req", id: "r3", op: "messages.listAttachments", args: {} });
  assert.equal(r.ok, false);
  assert.equal(r.code, "INTERNAL");
  assert.match(r.message, /尚未实现/);
});
