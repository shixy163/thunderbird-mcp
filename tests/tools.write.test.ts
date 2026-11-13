import test from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MAX_IDS,
  buildDeleteArgs,
  buildDraftDetails,
  filterKnownTags,
  registerWriteTools,
  toTagKeys,
  validateIds,
} from "../src/tools/write.ts";
import { BridgeError } from "../src/protocol/errors.ts";

/**
 * 写工具层的护栏（Task 8）。
 *
 * 这一层只做「参数映射 + 校验 + 结果归一化」，真实效果必须由扩展侧承担，
 * 所以这里全部建立在假 rpc 上：断言的是「发出去的是什么请求、错误怎么翻」，
 * 不是「Thunderbird 会怎么执行」。
 *
 * 三条不可退让的底线（对应 brief 的红线）：
 *  1) 任何写工具都不得发出删信/发信之外的额外请求；删信请求里不得出现永久删除选项；
 *  2) ids 空数组 / 超上限必须回 BAD_REQUEST，不能静默成功（模型会以为删了 0 封就等于删了）；
 *  3) 未知标签不得静默丢弃：部分未知 → 回 unknown_tags；全未知 → UNKNOWN_TAG。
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

/** 取某个写工具的 handler，直接调用（跳过 MCP 传输层）。 */
function toolOf(script: Record<string, (args: any) => any>, name: string) {
  const { tools, mcp } = fakeMcp();
  const rpc = fakeRpc(script);
  registerWriteTools(mcp, rpc as any);
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `没有注册工具 ${name}`);
  return { tool: tool!, rpc, tools };
}

function body(r: any) {
  return JSON.parse(r.content[0].text);
}

function opsOf(rpc: { calls: Call[] }) {
  return rpc.calls.map((c) => c[0]);
}

const KNOWN_TAGS = [
  { key: "$label1", tag: "重要" },
  { key: "$label2", tag: "待办" },
];

// ---------- buildDraftDetails ----------

test("buildDraftDetails 组装收件人与纯文本体", () => {
  const d = buildDraftDetails({ to: ["a@b.c"], cc: ["d@e.f"], subject: "s", body_text: "hi" });
  assert.deepEqual(d.to, ["a@b.c"]);
  assert.deepEqual(d.cc, ["d@e.f"]);
  assert.equal(d.plainTextBody, "hi");
  assert.equal(d.isPlainText, true);
});

test("buildDraftDetails 传 html 时不设 isPlainText", () => {
  const d = buildDraftDetails({ to: [], subject: "s", body_text: "hi", body_html: "<b>hi</b>" });
  assert.equal(d.body, "<b>hi</b>");
  assert.equal(d.isPlainText, false);
});

test("buildDraftDetails：html 模式下不把纯文本塞进 plainTextBody（否则 TB 会忽略 HTML）", () => {
  const d = buildDraftDetails({ subject: "s", body_text: "hi", body_html: "<b>hi</b>" });
  // TB 的取值是 `plainTextBody || body`：isPlainText=false 时若还带着 plainTextBody，
  // 源码里走的是 `compFields.body = details.body`，plainTextBody 不参与；但显式带上去
  // 会让「这封草稿到底是纯文本还是 HTML」在回包里看不出真实意图，所以干脆不带。
  assert.equal("plainTextBody" in d, false);
  assert.equal("body" in d, true);
});

test("buildDraftDetails：is_plain_text=false 但没有 body_html 直接拒（否则会存成空正文）", () => {
  assert.throws(
    () => buildDraftDetails({ subject: "s", body_text: "hi", is_plain_text: false }),
    (e: any) => e instanceof BridgeError && e.code === "BAD_REQUEST",
  );
});

test("buildDraftDetails：is_plain_text=true 显式压过 body_html", () => {
  const d = buildDraftDetails({ subject: "s", body_text: "hi", body_html: "<b>hi</b>", is_plain_text: true });
  assert.equal(d.isPlainText, true);
  assert.equal(d.plainTextBody, "hi");
  assert.equal("body" in d, false);
});

test("buildDraftDetails 丢掉空的收件人条目，不编造 bcc", () => {
  const d = buildDraftDetails({ to: ["a@b.c", "  ", ""], subject: "s", body_text: "x" });
  assert.deepEqual(d.to, ["a@b.c"]);
  assert.deepEqual(d.bcc, []);
});

// ---------- validateIds ----------

test("validateIds 拒绝空数组与超过 100", () => {
  assert.throws(() => validateIds([]), (e: any) => e.code === "BAD_REQUEST");
  assert.throws(
    () => validateIds(Array.from({ length: 101 }, (_, i) => String(i))),
    (e: any) => e.code === "BAD_REQUEST",
  );
  assert.deepEqual(validateIds(["1", "2"]), ["1", "2"]);
});

test("MAX_IDS 就是 100（写进错误消息与描述，不能漂）", () => {
  assert.equal(MAX_IDS, 100);
  assert.deepEqual(
    validateIds(Array.from({ length: MAX_IDS }, (_, i) => String(i))).length,
    MAX_IDS,
  );
});

test("validateIds 保留数字 id 的原类型（模型常把 id 当数字回传，不能 String 化）并拒绝空值", () => {
  // 真机 TB 159 的 id 就是 number；转成 string 再发回 TB 是没验证过的路径
  assert.deepEqual(validateIds([1, "2"] as any), [1, "2"]);
  assert.throws(() => validateIds([" "]), (e: any) => e.code === "BAD_REQUEST");
  assert.throws(() => validateIds([null] as any), (e: any) => e.code === "BAD_REQUEST");
});

// ---------- 标签映射 ----------

test("filterKnownTags 返回未知标签而不是静默丢弃", () => {
  const known = [{ key: "$label1", tag: "重要" }] as any;
  const r = filterKnownTags(["重要", "不存在"], known);
  assert.deepEqual(r, { known: ["重要"], unknown: ["不存在"] });
});

test("toTagKeys 把标签名映射成 key（TB 的 update 只认 key，名字会被静默丢弃）", () => {
  const r = toTagKeys(["重要", "$label2", "不存在"], KNOWN_TAGS);
  assert.deepEqual(r, { keys: ["$label1", "$label2"], unknown: ["不存在"] });
});

test("toTagKeys 大小写/空格容错，且同一个标签被两种写法命中时只出现一次", () => {
  const r = toTagKeys([" Important ", "important", "$LABEL1"], [{ key: "$label1", tag: "Important" }]);
  assert.deepEqual(r.keys, ["$label1"]);
  assert.deepEqual(r.unknown, []);
});

test("toTagKeys：精确大小写优先（有两个仅大小写不同的标签时，原样写法必须命中它自己）", () => {
  const known = [
    { key: "$label1", tag: "Work" },
    { key: "$label2", tag: "work" },
  ];
  assert.deepEqual(toTagKeys(["Work"], known).keys, ["$label1"]);
  assert.deepEqual(toTagKeys(["work"], known).keys, ["$label2"]);
  assert.deepEqual(toTagKeys(["$LABEL2"], known).keys, ["$label2"]);
});

test("toTagKeys：只靠大小写不敏感匹配到多个不同 key 时抛 UNKNOWN_TAG，不静默打错标签", () => {
  const known = [
    { key: "$label1", tag: "Work" },
    { key: "$label2", tag: "work" },
  ];
  // "WORK" 与两个显示名都只差大小写，折叠后会同时指向 $label1/$label2。
  // 早期实现用 toLowerCase() 建 Map，后写入者覆盖前者 → 调用方拿到的是错的那个 key。
  assert.throws(
    () => toTagKeys(["WORK"], known),
    (e: any) => {
      assert.ok(e instanceof BridgeError, "应为 BridgeError");
      assert.equal(e.code, "UNKNOWN_TAG");
      assert.match(e.message, /歧义/);
      assert.match(e.message, /\$label1/);
      assert.match(e.message, /\$label2/);
      return true;
    },
  );
});

test("toTagKeys：多个 key 折叠同名但调用方写的是精确 key 时不报歧义", () => {
  const known = [
    { key: "$label1", tag: "Work" },
    { key: "$label2", tag: "work" },
  ];
  assert.deepEqual(toTagKeys(["$label1", "$label2"], known).keys, ["$label1", "$label2"]);
});

test("set_tags：标签歧义时翻成 UNKNOWN_TAG，且一封都不改", async () => {
  const { tool, rpc } = toolOf(
    {
      "messages.tags.list": () => [
        { key: "$label1", tag: "Work" },
        { key: "$label2", tag: "work" },
      ],
      "messages.update": () => ({}),
    },
    "set_tags",
  );
  const b = body(await tool.handler({ ids: ["1"], tags: ["WORK"] }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "UNKNOWN_TAG");
  assert.deepEqual(opsOf(rpc), ["messages.tags.list"], "歧义未解决前不得改任何邮件");
});

test("toTagKeys 不把未知标签当成自己（未知项保持原样回给调用方）", () => {
  const r = toTagKeys([" 不存在 "], KNOWN_TAGS);
  assert.deepEqual(r.keys, []);
  assert.deepEqual(r.unknown, [" 不存在 "], "回传的应是调用方原文，便于它自己对照");
});

// ---------- 删信参数 ----------

test("buildDeleteArgs 永不传永久删除选项", () => {
  const a = buildDeleteArgs(["1"]);
  assert.deepEqual(a, { messageIds: ["1"] });
  assert.deepEqual(Object.keys(a), ["messageIds"], "多一个键就等于给了永久删除的门");
});

// ---------- create_draft ----------

test("create_draft：静默存草稿（mode=draft），并把 TB 的 messages[] 映射成草稿位置", async () => {
  const { tool, rpc } = toolOf(
    {
      "messages.saveMessage": () => ({
        mode: "draft",
        messages: [{ id: "d1", folder: { path: "/Drafts", accountId: "acc-1" } }],
      }),
    },
    "create_draft",
  );
  const r = await tool.handler({ to: ["a@b.c"], subject: "s", body_text: "hi" });
  const b = body(r);
  assert.equal(b.ok, true);
  assert.equal(b.message_id, "d1");
  assert.equal(b.draft_folder_path, "/Drafts");
  assert.equal(b.saved, 1);

  // 请求形态：只调 saveMessage，且 mode 必须是 draft
  assert.deepEqual(opsOf(rpc), ["messages.saveMessage"]);
  assert.deepEqual(rpc.calls[0][1].options, { mode: "draft" });
  assert.deepEqual(rpc.calls[0][1].details.to, ["a@b.c"]);
});

test("create_draft：TB 没回 messages[] 时如实说「不知道存在哪」，不编造路径", async () => {
  const { tool } = toolOf({ "messages.saveMessage": () => ({ mode: "draft", messages: [] }) }, "create_draft");
  const b = body(await tool.handler({ subject: "s", body_text: "hi" }));
  assert.equal(b.ok, true);
  assert.equal(b.saved, 0);
  assert.equal(b.draft_folder_path, null);
  assert.equal(b.message_id, null);
  assert.match(b.note, /草稿/);
});

test("create_draft：saveMessage 回包不合契约时报 INTERNAL（不当成成功）", async () => {
  const { tool } = toolOf({ "messages.saveMessage": () => "ok" }, "create_draft");
  const b = body(await tool.handler({ subject: "s", body_text: "hi" }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "INTERNAL");
});

test("create_draft：TB 未连接时翻成 retryable 错误，不抛到传输层", async () => {
  const { tool } = toolOf(
    {
      "messages.saveMessage": () => {
        throw new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接");
      },
    },
    "create_draft",
  );
  const r = await tool.handler({ subject: "s", body_text: "hi" });
  assert.equal(r.isError, true);
  const b = body(r);
  assert.equal(b.code, "THUNDERBIRD_NOT_CONNECTED");
  assert.equal(b.retryable, true);
});

// ---------- move_message ----------

test("move_message：先用 folders.resolve 拿 id，再一次性 move（不逐封循环）", async () => {
  const { tool, rpc } = toolOf(
    {
      "folders.resolve": () => ({ id: "f-archive", path: "/Archives" }),
      "messages.move": () => ({}),
    },
    "move_message",
  );
  const b = body(await tool.handler({ ids: ["1", "2"], to_folder: "归档" }));
  assert.equal(b.ok, true);
  // requested/moved 都是请求数：TB 对「已在目标文件夹」的邮件静默 continue。
  // 字段名写成 moved 会让模型以为「移动了 2 封」是核实过的事实，所以两个都回。
  assert.equal(b.requested, 2);
  assert.equal(b.moved, 2);
  assert.deepEqual(opsOf(rpc), ["folders.resolve", "messages.move"]);
  assert.deepEqual(rpc.calls[1][1], { messageIds: ["1", "2"], folderId: "f-archive" });
});

test("move_message：文件夹解析不出 id 时报 FOLDER_NOT_FOUND（不发 move 请求）", async () => {
  const { tool, rpc } = toolOf(
    {
      "folders.resolve": () => {
        throw new BridgeError("FOLDER_NOT_FOUND", "文件夹未找到: 不存在");
      },
      "messages.move": () => ({}),
    },
    "move_message",
  );
  const b = body(await tool.handler({ ids: ["1"], to_folder: "不存在" }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "FOLDER_NOT_FOUND");
  assert.deepEqual(opsOf(rpc), ["folders.resolve"]);
});

test("move_message：解析结果缺 id 也按 FOLDER_NOT_FOUND 处理，不盲发 undefined", async () => {
  const { tool, rpc } = toolOf(
    { "folders.resolve": () => ({ path: "/Archives" }), "messages.move": () => ({}) },
    "move_message",
  );
  const b = body(await tool.handler({ ids: ["1"], to_folder: "归档" }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "FOLDER_NOT_FOUND");
  assert.deepEqual(opsOf(rpc), ["folders.resolve"]);
});

test("move_message：to_folder 为空白时直接 BAD_REQUEST", async () => {
  const { tool, rpc } = toolOf({ "folders.resolve": () => ({ id: "f" }) }, "move_message");
  const b = body(await tool.handler({ ids: ["1"], to_folder: "   " }));
  assert.equal(b.code, "BAD_REQUEST");
  assert.deepEqual(rpc.calls, []);
});

// ---------- mark_read ----------

test("mark_read：逐封 update，且 newProperties 只带 read（不夹带 flagged/junk/tags）", async () => {
  const { tool, rpc } = toolOf({ "messages.update": () => ({}) }, "mark_read");
  const b = body(await tool.handler({ ids: ["1", "2"], read: false }));
  assert.equal(b.ok, true);
  assert.equal(b.updated, 2);
  assert.deepEqual(b.failed, []);
  assert.deepEqual(rpc.calls.map((c) => c[1]), [
    { messageId: "1", newProperties: { read: false } },
    { messageId: "2", newProperties: { read: false } },
  ]);
});

test("mark_read：部分失败如实回 failed（既不静默也不算整体失败）", async () => {
  const { tool } = toolOf(
    {
      "messages.update": ({ messageId }: any) => {
        if (messageId === "2") throw new BridgeError("MESSAGE_NOT_FOUND", "邮件不存在: 2");
        return {};
      },
    },
    "mark_read",
  );
  const b = body(await tool.handler({ ids: ["1", "2", "3"], read: true }));
  assert.equal(b.ok, true);
  assert.equal(b.updated, 2);
  assert.equal(b.partial, true);
  assert.deepEqual(
    b.failed.map((f: any) => [f.id, f.code]),
    [["2", "MESSAGE_NOT_FOUND"]],
  );
});

test("mark_read：全部失败时 ok=false，回第一个错误码（不让模型以为成功了）", async () => {
  const { tool } = toolOf(
    {
      "messages.update": () => {
        throw new BridgeError("MESSAGE_NOT_FOUND", "邮件不存在");
      },
    },
    "mark_read",
  );
  const b = body(await tool.handler({ ids: ["1", "2"], read: true }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "MESSAGE_NOT_FOUND");
});

test("mark_read：连接断开后不再继续刷剩下 98 封", async () => {
  let n = 0;
  const { tool } = toolOf(
    {
      "messages.update": () => {
        n++;
        throw new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接");
      },
    },
    "mark_read",
  );
  const b = body(await tool.handler({ ids: Array.from({ length: 100 }, (_, i) => String(i)), read: true }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "THUNDERBIRD_NOT_CONNECTED");
  assert.equal(n, 1, "连接已断时逐封重试只会白刷 100 次超时");
});

// ---------- set_tags ----------

test("set_tags：先把标签名映射成 key，再逐封替换（TB 只认 key）", async () => {
  const { tool, rpc } = toolOf(
    { "messages.tags.list": () => KNOWN_TAGS, "messages.update": () => ({}) },
    "set_tags",
  );
  const b = body(await tool.handler({ ids: ["1"], tags: ["重要"] }));
  assert.equal(b.ok, true);
  assert.equal(b.updated, 1);
  assert.deepEqual(b.applied_tags, ["$label1"]);
  assert.deepEqual(b.unknown_tags, []);
  const update = rpc.calls.find((c) => c[0] === "messages.update")!;
  assert.deepEqual(update[1], { messageId: "1", newProperties: { tags: ["$label1"] } });
});

test("set_tags：部分未知标签照常生效，并把未知项回给调用方", async () => {
  const { tool } = toolOf(
    { "messages.tags.list": () => KNOWN_TAGS, "messages.update": () => ({}) },
    "set_tags",
  );
  const b = body(await tool.handler({ ids: ["1"], tags: ["重要", "不存在"] }));
  assert.equal(b.ok, true);
  assert.deepEqual(b.applied_tags, ["$label1"]);
  assert.deepEqual(b.unknown_tags, ["不存在"]);
});

test("set_tags：全部未知时抛 UNKNOWN_TAG，且一封都不改", async () => {
  const { tool, rpc } = toolOf(
    { "messages.tags.list": () => KNOWN_TAGS, "messages.update": () => ({}) },
    "set_tags",
  );
  const b = body(await tool.handler({ ids: ["1", "2"], tags: ["不存在"] }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "UNKNOWN_TAG");
  assert.match(b.message, /重要/, "错误消息要列出可用标签，否则模型只能瞎猜");
  assert.deepEqual(opsOf(rpc), ["messages.tags.list"]);
});

test("set_tags：空 tags 数组直接 BAD_REQUEST（清空标签是另一个语义，不做静默兜底）", async () => {
  const { tool, rpc } = toolOf({ "messages.tags.list": () => KNOWN_TAGS }, "set_tags");
  const b = body(await tool.handler({ ids: ["1"], tags: [] }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "BAD_REQUEST");
  assert.deepEqual(rpc.calls, []);
});

test("set_tags：tags.list 回非数组时按 INTERNAL 处理（契约破坏，别当「没有标签」）", async () => {
  const { tool } = toolOf({ "messages.tags.list": () => ({ nope: 1 }) }, "set_tags");
  const b = body(await tool.handler({ ids: ["1"], tags: ["重要"] }));
  assert.equal(b.ok, false);
  assert.equal(b.code, "INTERNAL");
});

// ---------- delete_message ----------

test("delete_message：只发 messages.delete，参数里只有 messageIds", async () => {
  const { tool, rpc } = toolOf({ "messages.delete": () => ({}) }, "delete_message");
  const b = body(await tool.handler({ ids: ["1", "2"] }));
  assert.equal(b.ok, true);
  assert.equal(b.requested, 2, "请求数（实际删除数 TB 不回执）");
  assert.equal(b.deleted, 2);
  assert.deepEqual(opsOf(rpc), ["messages.delete"]);
  assert.deepEqual(rpc.calls[0][1], { messageIds: ["1", "2"] });
});

test("delete_message：不宣称「一定进了回收站」（IMAP 账户可能被设置为直接删除）", async () => {
  const { tool } = toolOf({ "messages.delete": () => ({}) }, "delete_message");
  const b = body(await tool.handler({ ids: ["1"] }));
  assert.equal(b.deletion, "account_default");
  assert.equal("moved_to_trash" in b, false, "账户设置为直接删除时这句就是假话");
  assert.match(b.note, /账户/);
});

// ---------- 批量上限（红线：空数组/超上限必须报错，不能静默成功） ----------

const WRITE_CALLS: Array<[name: string, script: Record<string, (args: any) => any>, args: any]> = [
  ["move_message", { "folders.resolve": () => ({ id: "f" }), "messages.move": () => ({}) }, { to_folder: "归档" }],
  ["mark_read", { "messages.update": () => ({}) }, { read: true }],
  ["set_tags", { "messages.tags.list": () => KNOWN_TAGS, "messages.update": () => ({}) }, { tags: ["重要"] }],
  ["delete_message", { "messages.delete": () => ({}) }, {}],
];

for (const [name, script, extra] of WRITE_CALLS) {
  test(`${name}：ids 空数组 → BAD_REQUEST，且一个请求都不发`, async () => {
    const { tool, rpc } = toolOf(script, name);
    const r = await tool.handler({ ...extra, ids: [] });
    assert.equal(r.isError, true);
    const b = body(r);
    assert.equal(b.ok, false);
    assert.equal(b.code, "BAD_REQUEST");
    assert.deepEqual(rpc.calls, [], "空 ids 绝不能变成「成功改了 0 封」");
  });

  test(`${name}：ids 超过 100 → BAD_REQUEST，且一个请求都不发`, async () => {
    const { tool, rpc } = toolOf(script, name);
    const b = body(await tool.handler({ ...extra, ids: Array.from({ length: MAX_IDS + 1 }, (_, i) => String(i)) }));
    assert.equal(b.ok, false);
    assert.equal(b.code, "BAD_REQUEST");
    assert.deepEqual(rpc.calls, []);
  });
}

// ---------- 注册 ----------

test("registerWriteTools 注册 5 个写工具，且都有 title/description/inputSchema", () => {
  const { tools, mcp } = fakeMcp();
  registerWriteTools(mcp, fakeRpc() as any);
  assert.deepEqual(
    tools.map((t) => t.name),
    ["create_draft", "move_message", "mark_read", "set_tags", "delete_message"],
  );
  for (const t of tools) {
    assert.ok(t.config.title, `${t.name} 缺少 title`);
    assert.ok(t.config.description, `${t.name} 缺少 description`);
    assert.ok(t.config.inputSchema, `${t.name} 缺少 inputSchema`);
  }
});

test("move/delete 的 description 写明计数是请求数（不得再混回「实际数」口径）", () => {
  const { tools, mcp } = fakeMcp();
  registerWriteTools(mcp, fakeRpc() as any);
  for (const name of ["move_message", "delete_message"]) {
    const t = tools.find((x) => x.name === name)!;
    assert.match(t.config.description, /请求数/, `${name} 的描述必须说清计数口径`);
    assert.match(t.config.description, /静默跳过/, `${name} 的描述必须说清 TB 可能跳过部分邮件`);
  }
});
