import test from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  buildSearchArgs,
  shapeSearchResult,
  shapeFullMessage,
  invokeSearch,
  invokeGetMessage,
  toErrorResult,
  registerReadTools,
  MAX_SEARCH_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_CONTINUE_CALLS,
  DEFAULT_MAX_BODY_CHARS,
} from "../src/tools/read.ts";
import { registerAllTools } from "../src/tools/index.ts";
import { htmlToText } from "../src/util/text.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 工具层的护栏：`src/tools/**` 只做「参数映射 + 结果归一化」，不含任何业务判断。
 * 所有断言都建立在假 rpc 上，不需要 Thunderbird。
 */

type Call = [op: string, args: any, timeoutMs?: number];

function fakeRpc(script: Record<string, (args: any) => any> = {}) {
  const calls: Call[] = [];
  return {
    calls,
    request: async (op: string, args: any, timeoutMs?: number) => {
      calls.push([op, args, timeoutMs]);
      const handler = script[op];
      if (!handler) throw new Error(`测试未预期的 op: ${op}`);
      return handler(args);
    },
  };
}

function hdr(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: `s${id}`,
    author: `a${id} <a${id}@example.com>`,
    date: "2026-01-01T00:00:00Z",
    read: true,
    flagged: false,
    tags: [],
    size: 100,
    folder: { path: "/INBOX" },
    ...extra,
  };
}

// ---------- buildSearchArgs：只做映射与夹紧 ----------

test("search 默认 limit=20，超上限被夹紧，低于 1 被抬到 1", () => {
  assert.equal(DEFAULT_SEARCH_LIMIT, 20);
  assert.equal(MAX_SEARCH_LIMIT, 100);
  assert.equal(buildSearchArgs({}).limit, DEFAULT_SEARCH_LIMIT);
  assert.equal(buildSearchArgs({ limit: 500 }).limit, MAX_SEARCH_LIMIT);
  assert.equal(buildSearchArgs({ limit: 0 }).limit, 1);
  // messagesPerPage 必须与 limit 一致，否则扩展一页的条数和宿主以为的不一样
  assert.equal(buildSearchArgs({ limit: 37 }).queryInfo.messagesPerPage, 37);
});

test("search 把工具参数映射成 queryInfo 字段（snake_case → TB camelCase）", () => {
  const a = buildSearchArgs({
    folder: "收件箱",
    author: "a@b",
    subject: "s",
    body: "b",
    full_text: "ft",
    from_date: "2026-01-01T00:00:00Z",
    to_date: "2026-02-01",
    unread: true,
    has_attachment: true,
    limit: 5,
    offset: 7,
  });
  assert.equal(a.folderPath, "收件箱");
  assert.equal(a.offset, 7);
  assert.deepEqual(
    { ...a.queryInfo, tags: undefined },
    {
      author: "a@b",
      subject: "s",
      body: "b",
      fullText: "ft",
      fromDate: "2026-01-01T00:00:00Z",
      toDate: "2026-02-01",
      unread: true,
      attachment: true,
      messagesPerPage: 5,
      tags: undefined,
    },
  );
  // 未传的条件不能出现在 queryInfo 里：TB 会把 undefined 当条件还是忽略不好假设，不能赌
  const empty = buildSearchArgs({});
  assert.deepEqual(Object.keys(empty.queryInfo), ["messagesPerPage"]);
});

test("search 显式 false 的 unread/has_attachment 必须保留（区别「不筛」与「筛已读/无附件」）", () => {
  const a = buildSearchArgs({ unread: false, has_attachment: false });
  assert.equal(a.queryInfo.unread, false);
  assert.equal(a.queryInfo.attachment, false);
});

test("search 拒绝非法日期，不把脏字符串透传给 TB", () => {
  assert.throws(() => buildSearchArgs({ from_date: "昨天" }), (e: any) => e.code === "BAD_REQUEST");
  assert.throws(() => buildSearchArgs({ to_date: "2026-13-45" }), (e: any) => e.code === "BAD_REQUEST");
  // 合法形态不得误杀
  assert.doesNotThrow(() => buildSearchArgs({ from_date: "2026-01-01" }));
  assert.doesNotThrow(() => buildSearchArgs({ to_date: "2026-01-01T10:20:30.000Z" }));
  assert.doesNotThrow(() => buildSearchArgs({ to_date: "2026-01-01T10:20:30+08:00" }));
});

// ---------- shapeSearchResult：字段归一化 ----------

test("shapeSearchResult 归一化字段（camelCase → 契约字段）", () => {
  const out = shapeSearchResult([hdr("1", { flagged: true, read: false, tags: ["t"], size: 10 })]);
  assert.deepEqual(out.messages[0], {
    id: "1",
    subject: "s1",
    author: "a1 <a1@example.com>",
    date: "2026-01-01T00:00:00Z",
    read: false,
    flagged: true,
    tags: ["t"],
    size: 10,
    folder_path: "/INBOX",
  });
});

test("shapeSearchResult: tags 缺省成 []，folder 缺失时不编造 folder_path", () => {
  const out = shapeSearchResult([{ id: "1", subject: "s", author: "a", date: "d", read: true, flagged: false, size: 1 }]);
  assert.deepEqual(out.messages[0].tags, []);
  assert.equal(out.messages[0].folder_path, undefined);
  // 不返回 has_attachments：MessageHeader 没有该字段，伪造它等于撒谎
  assert.equal("has_attachments" in out.messages[0], false);
});

// ---------- htmlToText ----------

test("htmlToText 去标签、解实体、压缩空行", () => {
  const t = htmlToText("<div>Hello <b>World</b></div><p>a&amp;b</p><p></p><p></p><p>x</p>");
  assert.equal(t, "Hello World\n\na&b\n\nx");
});

test("htmlToText 用真实营销/通知邮件片段：去 head/style/script，表格不粘连", () => {
  const html = `<html><head><style>.x{color:red}</style><title>忽略我</title></head>
<body><div>您好，</div><div>附件见邮件。</div><br/>
<table><tr><td>订单号</td><td>SO-2026-001</td></tr><tr><td>金额</td><td>&yen;1,280.00</td></tr></table>
<p>请确认&nbsp;&amp;&nbsp;回复。</p><script>alert('x')</script></body></html>`;
  assert.equal(
    htmlToText(html),
    "您好，\n\n附件见邮件。\n\n订单号 SO-2026-001\n\n金额 ¥1,280.00\n\n请确认 & 回复。",
  );
});

test("htmlToText 实体解码：命名/十进制/十六进制/未知实体保留原样", () => {
  assert.equal(htmlToText("a&amp;b &#39;q&#39; &#x27;x&#x27; &nbsp;y &unknown; &#8212;"), "a&b 'q' 'x' y &unknown; —");
  assert.equal(htmlToText("&lt;script&gt; 是文本不是标签"), "<script> 是文本不是标签");
});

test("htmlToText br 转换行、行尾空白清掉、3+ 空行压到 1 个空行", () => {
  assert.equal(htmlToText("a<br>b<br/>c<br />d"), "a\nb\nc\nd");
  assert.equal(htmlToText("  <p>a   b  </p>\n\n\n\n\n<p>c</p>  "), "a b\n\nc");
  assert.equal(htmlToText(""), "");
  assert.equal(htmlToText("   \n\t "), "");
});

test("htmlToText 注释不泄漏", () => {
  assert.equal(htmlToText("<p>a<!-- 内部备注 -->b</p>"), "ab");
});

// ---------- shapeFullMessage ----------

test("shapeFullMessage: HTML 正文转纯文本，附件映射成 snake_case", () => {
  const out = shapeFullMessage(
    {
      id: "m1",
      subject: "s",
      author: "a <a@b>",
      recipients: ["r@x"],
      ccList: ["c@x"],
      date: "2026-01-01T00:00:00Z",
      contentType: "text/html",
      body: "<p>Hello</p><p>World</p>",
      decryptionStatus: "none",
      attachments: [{ name: "a.pdf", size: 9, contentType: "application/pdf", partName: "2" }],
    },
    1000,
  );
  assert.equal(out.body_text, "Hello\n\nWorld");
  assert.equal(out.body_truncated, false);
  assert.equal(out.body_chars, "Hello\n\nWorld".length);
  assert.deepEqual(out.attachments, [{ name: "a.pdf", size: 9, content_type: "application/pdf", part_name: "2" }]);
  assert.deepEqual(out.cc, ["c@x"]);
  assert.deepEqual(out.recipients, ["r@x"]);
  assert.equal(out.id, "m1");
});

test("shapeFullMessage: text/plain 原样保留，超长截断并标记", () => {
  const msg = { id: "m", contentType: "text/plain", body: "x".repeat(50) };
  const out = shapeFullMessage({ ...msg }, 10);
  assert.equal(out.body_text.length, 10);
  assert.equal(out.body_truncated, true);
  assert.equal(out.body_chars, 50);

  const exact = shapeFullMessage({ ...msg, body: "x".repeat(10) }, 10);
  assert.equal(exact.body_truncated, false);
});

test("shapeFullMessage: 正文缺失（headersOnly / 解密失败）不报错，给空串与状态", () => {
  const out = shapeFullMessage({ id: "m", contentType: "text/plain", decryptionStatus: "fail", headersOnly: true }, 1000);
  assert.equal(out.body_text, "");
  assert.equal(out.body_chars, 0);
  assert.equal(out.body_truncated, false);
  assert.equal(out.decryption_status, "fail");
  assert.equal(out.headers_only, true);
});

// ---------- invokeSearch：op 与参数 ----------

test("search_messages 通过 messages.query 请求，且不索要 returnMessageListId（那会让 TB 只回一个字符串 id）", async () => {
  const rpc = fakeRpc({ "messages.query": () => ({ listId: null, messages: [hdr("1")] }) });
  const res = await invokeSearch(rpc, { subject: "发票", limit: 5 });
  assert.equal(rpc.calls[0][0], "messages.query");
  assert.equal(rpc.calls[0][1].queryInfo.subject, "发票");
  assert.equal(rpc.calls[0][1].queryInfo.messagesPerPage, 5);
  assert.equal("returnMessageListId" in rpc.calls[0][1].queryInfo, false);
  assert.equal(res.ok, true);
  assert.equal(res.messages.length, 1);
  assert.equal(res.total_estimate, 1);
  assert.equal(res.total_exact, true);
});

test("search_messages: folder 先经 folders.resolve 换 id，再作为 folderId 传下去", async () => {
  const rpc = fakeRpc({
    "folders.resolve": () => ({ id: "f-inbox", path: "/INBOX" }),
    "messages.query": () => ({ listId: null, messages: [] }),
  });
  await invokeSearch(rpc, { folder: "收件箱" });
  assert.equal(rpc.calls[0][0], "folders.resolve");
  assert.equal(rpc.calls[0][1].path, "收件箱");
  assert.equal(rpc.calls[1][1].queryInfo.folderId, "f-inbox");
});

test("search_messages: offset+limit 超首屏时用 continueList 补齐（分页真的生效）", async () => {
  const pages = [
    { listId: "L1", messages: [hdr("1"), hdr("2")] },
    { listId: null, messages: [hdr("3"), hdr("4")] },
  ];
  let i = 0;
  const rpc = fakeRpc({
    "messages.query": () => pages[i++],
    "messages.continueList": (args) => {
      assert.equal(args.listId, "L1");
      return pages[i++];
    },
  });
  const res = await invokeSearch(rpc, { limit: 10, offset: 2 });
  assert.deepEqual(
    rpc.calls.map((c) => c[0]),
    ["messages.query", "messages.continueList"],
  );
  assert.deepEqual(
    res.messages.map((m) => m.id),
    ["3", "4"],
  );
  assert.equal(res.total_estimate, 4);
  assert.equal(res.total_exact, true, "拿到 listId=null 说明列表已取尽，总数精确");
  assert.equal(res.has_more, false);
});

test("search_messages: offset 超出可用条数时给空列表，不抛错", async () => {
  const rpc = fakeRpc({ "messages.query": () => ({ listId: null, messages: [hdr("1")] }) });
  const res = await invokeSearch(rpc, { limit: 10, offset: 5 });
  assert.deepEqual(res.messages, []);
  assert.equal(res.total_estimate, 1);
  assert.equal(res.has_more, false);
});

test("search_messages: 扩展只回数组（拿不到 listId）时明确降级，不假装有分页", async () => {
  const rpc = fakeRpc({ "messages.query": () => [hdr("1"), hdr("2")] });
  const res = await invokeSearch(rpc, { limit: 10 });
  assert.equal(res.messages.length, 2);
  assert.equal(res.total_exact, false, "没有 listId 就无法确认是否还有下一页");
  assert.equal(res.has_more, false);
  assert.equal(res.pagination, "single_page");
});

test("search_messages: 扩展一直回同一个 listId 时不会死循环，上限后按近似值收尾", async () => {
  let n = 0;
  const rpc = fakeRpc({
    "messages.query": () => ({ listId: "L", messages: [hdr(`q${n++}`)] }),
    "messages.continueList": () => ({ listId: "L", messages: [hdr(`c${n++}`)] }),
  });
  const res = await invokeSearch(rpc, { limit: 100 });
  assert.equal(rpc.calls.length, 1 + MAX_CONTINUE_CALLS);
  assert.equal(res.total_exact, false);
  assert.equal(res.has_more, true);
  assert.equal(res.pagination, "lower_bound");
});

test("search_messages: tags 用人类可读标签名，先查标签表换成 key（TB 只认 key，且未知标签会静默返回空）", async () => {
  const rpc = fakeRpc({
    "messages.tags.list": () => [
      { key: "important", tag: "重要", color: "#FF0000" },
      { key: "todo", tag: "待办", color: "#00FF00" },
    ],
    "messages.query": () => ({ listId: null, messages: [] }),
  });
  await invokeSearch(rpc, { tags: ["重要"] });
  assert.equal(rpc.calls[0][0], "messages.tags.list");
  const tags = rpc.calls[1][1].queryInfo.tags;
  assert.deepEqual(tags, { tags: { important: true }, mode: "all" });
});

test("search_messages: 未知标签报 UNKNOWN_TAG 并列出可用标签，不退化成空结果", async () => {
  const rpc = fakeRpc({
    "messages.tags.list": () => [{ key: "important", tag: "重要", color: "#FF0000" }],
    "messages.query": () => ({ listId: null, messages: [] }),
  });
  await assert.rejects(
    () => invokeSearch(rpc, { tags: ["不存在的标签"] }),
    (e: any) => {
      assert.equal(e.code, "UNKNOWN_TAG");
      assert.match(e.message, /重要/);
      return true;
    },
  );
  assert.deepEqual(
    rpc.calls.map((c) => c[0]),
    ["messages.tags.list"],
    "标签未知时不该继续发起搜索",
  );
});

// ---------- invokeGetMessage ----------

test("get_message 通过 messages.getFull 请求，带长超时（读盘/解密可能慢）", async () => {
  const rpc = fakeRpc({
    "messages.getFull": () => ({ id: "m1", subject: "s", author: "a", contentType: "text/plain", body: "hi" }),
  });
  const res = await invokeGetMessage(rpc, { id: "m1" });
  assert.equal(rpc.calls[0][0], "messages.getFull");
  assert.equal(rpc.calls[0][1].messageId, "m1");
  assert.ok((rpc.calls[0][2] ?? 0) >= 20_000, `超时过短: ${rpc.calls[0][2]}`);
  assert.equal(res.ok, true);
  assert.equal(res.body_text, "hi");
  assert.equal(res.body_truncated, false);
});

test("get_message: max_body_chars 缺省取默认值，显式值透传", async () => {
  const seen: number[] = [];
  const rpc = fakeRpc({
    "messages.getFull": () => ({ id: "m", contentType: "text/plain", body: "x".repeat(50) }),
  });
  const dflt = await invokeGetMessage(rpc, { id: "m" });
  assert.equal(DEFAULT_MAX_BODY_CHARS, 20_000);
  assert.ok(dflt.body_chars === 50);
  seen.push(dflt.body_text.length);
  const cut = await invokeGetMessage(rpc, { id: "m", max_body_chars: 8 });
  assert.equal(cut.body_text.length, 8);
  assert.equal(cut.body_truncated, true);
});

test("get_message: 拒绝空 id", async () => {
  const rpc = fakeRpc({});
  await assert.rejects(
    () => invokeGetMessage(rpc, { id: "   " }),
    (e: any) => e.code === "BAD_REQUEST",
  );
  assert.equal(rpc.calls.length, 0);
});

// ---------- 错误封装 ----------

test("toErrorResult: BridgeError 原样映射成 {ok:false, code, message, retryable}", () => {
  const r = toErrorResult(new BridgeError("FOLDER_NOT_FOUND", "没这个文件夹"));
  assert.equal(r.isError, true);
  assert.deepEqual(JSON.parse((r.content[0] as any).text), {
    ok: false,
    code: "FOLDER_NOT_FOUND",
    message: "没这个文件夹",
    retryable: false,
  });
  const retry = toErrorResult(new BridgeError("THUNDERBIRD_TIMEOUT", "op 超时"));
  assert.equal(JSON.parse((retry.content[0] as any).text).retryable, true);
});

test("toErrorResult: 未知异常归一化成 INTERNAL，不泄漏堆栈", () => {
  const r = toErrorResult(new Error("boom"));
  const body = JSON.parse((r.content[0] as any).text);
  assert.equal(body.code, "INTERNAL");
  assert.equal(body.message, "boom");
  assert.equal(body.retryable, true);
  const weird = toErrorResult("plain string");
  assert.equal(JSON.parse((weird.content[0] as any).text).code, "INTERNAL");
});

// ---------- 工具注册 ----------

function fakeMcp() {
  const tools: Array<{ name: string; config: any; handler: (args: any) => Promise<any> }> = [];
  const mcp = {
    registerTool: (name: string, config: any, handler: (args: any) => Promise<any>) => {
      tools.push({ name, config, handler });
      return {};
    },
  };
  return { tools, mcp: mcp as unknown as McpServer };
}

test("registerReadTools 注册三个读工具（名称与顺序稳定）", () => {
  const { tools, mcp } = fakeMcp();
  registerReadTools(mcp, fakeRpc() as any);
  assert.deepEqual(
    tools.map((t) => t.name),
    ["list_folders", "search_messages", "get_message"],
  );
  for (const t of tools) assert.ok(t.config.description, `${t.name} 缺少 description`);
});

test("registerAllTools 是唯一的注册入口（server.ts 不再内联工具）", () => {
  const { tools, mcp } = fakeMcp();
  registerAllTools(mcp, fakeRpc() as any);
  assert.deepEqual(
    tools.map((t) => t.name),
    ["list_folders", "search_messages", "get_message"],
  );
});

test("search_messages 工具回包是 JSON，且模型可见字段齐全", async () => {
  const { tools, mcp } = fakeMcp();
  registerReadTools(mcp, fakeRpc({ "messages.query": () => ({ listId: null, messages: [hdr("1")] }) }) as any);
  const tool = tools.find((t) => t.name === "search_messages")!;
  const r = await tool.handler({ subject: "x" });
  const body = JSON.parse(r.content[0].text);
  assert.equal(body.ok, true);
  assert.ok(body.total_estimate >= 0);
  assert.deepEqual(Object.keys(body.messages[0]).sort(), [
    "author",
    "date",
    "flagged",
    "folder_path",
    "id",
    "read",
    "size",
    "subject",
    "tags",
  ]);
});

test("工具层把 rpc 失败翻译成结构化错误（不抛给 MCP 传输层）", async () => {
  const { tools, mcp } = fakeMcp();
  const rpc = {
    request: async () => {
      throw new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接");
    },
  } as any;
  registerReadTools(mcp, rpc);
  for (const name of ["list_folders", "search_messages", "get_message"]) {
    const tool = tools.find((t) => t.name === name)!;
    const args = name === "get_message" ? { id: "m1" } : {};
    const r = await tool.handler(args);
    assert.equal(r.isError, true, `${name} 未标记 isError`);
    const body = JSON.parse(r.content[0].text);
    assert.equal(body.ok, false);
    assert.equal(body.code, "THUNDERBIRD_NOT_CONNECTED");
    assert.equal(body.retryable, true);
  }
});
