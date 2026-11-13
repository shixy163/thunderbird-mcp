import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { RpcClient } from "../src/protocol/rpc.ts";
import { invokeSearch, invokeGetMessage } from "../src/tools/read.ts";
import { ALLOWED_OPS } from "../src/protocol/rpc.ts";

/**
 * 宿主 ↔ 扩展的**真接口**闭环（不需要 Thunderbird）：
 * 把 `RpcClient` 的帧出口接到 extension/*.js 的 `TBM.dispatch`，再把回包喂回去。
 *
 * 这能证明的：两侧的 op 名、args 形状、DTO 字段确实对得上（真机没跑也能抓住
 * "宿主发 camelCase 扩展读不到" 这类契约错位）。
 * 这不能证明的：TB 自身 API 的运行时语义（那只能靠读 omni.ja 源码 + 真机，见报告）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const FILES = ["rpc.js", "adapters/folders.js", "adapters/messages.js"];

/** 帧里的对象来自 vm realm：跨 realm 的数组/对象原型不同，deepEqual 会误报，先转成本 realm 的普通值。 */
function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function loadExtension(messenger: any): any {
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of FILES) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return sandbox.TBM;
}

/** 复刻 background.js 的派发回路：sink(帧) → TBM.dispatch → feed(回包)。 */
function loop(messenger: any): RpcClient {
  const TBM = loadExtension(messenger);
  let rpc: RpcClient;
  rpc = new RpcClient(
    (frame) => {
      Promise.resolve()
        .then(() => TBM.dispatch(frame))
        .then((res) => rpc.feed(res as any));
    },
    { defaultTimeoutMs: 3000 },
  );
  rpc.setConnected(true);
  return rpc;
}

function folder(id: string, fp: string, name: string) {
  return { id, path: fp, name, type: "folder", specialUse: [], subFolders: [] };
}

function header(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: `主题${id}`,
    author: `张三 <z${id}@example.com>`,
    date: new Date("2026-01-01T00:00:00Z"),
    read: false,
    flagged: true,
    tags: ["important"],
    size: 1000 + Number(id),
    folder: { path: "/INBOX", accountId: "acc-1" },
    ...extra,
  };
}

const ACCOUNTS = {
  accounts: { list: async () => [{ id: "acc-1", name: "work", type: "imap", folders: [folder("f-inbox", "/INBOX", "Inbox")] }] },
};

test("闭环：search_messages 全链路（folder→resolve→query→分页→摘要字段）", async () => {
  const pages = [
    { id: "L1", messages: [header("1"), header("2")] },
    { id: null, messages: [header("3")] },
  ];
  const queries: any[] = [];
  let page = 0;
  const rpc = loop({
    ...ACCOUNTS,
    messages: {
      query: async (info: any) => {
        queries.push(info);
        return pages[page++];
      },
      continueList: async (listId: string) => {
        assert.equal(listId, "L1");
        return pages[page++];
      },
    },
  });

  const res = await invokeSearch(rpc, { folder: "/INBOX", limit: 20, offset: 0 });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].folderId, "f-inbox", "folder 必须被换成 folderId");
  assert.deepEqual(
    plain(res.messages).map((m: any) => m.id),
    ["1", "2", "3"],
  );
  assert.equal(res.total_exact, true);
  assert.equal(res.has_more, false);
  const first = plain(res.messages)[0];
  assert.equal(first.subject, "主题1");
  assert.equal(first.author, "张三 <z1@example.com>");
  assert.equal(first.date, "2026-01-01T00:00:00.000Z", "Date 过帧后必须变成 ISO 字符串");
  assert.equal(first.folder_path, "/INBOX");
  assert.deepEqual(first.tags, ["important"]);
  assert.equal(first.read, false);
  assert.equal(first.flagged, true);
});

test("闭环：get_message 把 HTML 转成纯文本并列出附件", async () => {
  const rpc = loop({
    ...ACCOUNTS,
    messages: {
      get: async (id: string) => header(id),
      getFull: async () => ({
        contentType: "message/rfc822",
        partName: "",
        decryptionStatus: "none",
        parts: [
          {
            contentType: "multipart/mixed",
            partName: "1",
            parts: [
              { contentType: "text/html", partName: "1.1", body: "<div>您好</div><div>附件见下</div>" },
              { contentType: "application/pdf", partName: "2", name: "发票.pdf", size: 4096 },
            ],
          },
        ],
      }),
    },
  });

  const res = await invokeGetMessage(rpc, { id: "m1" });
  assert.equal(res.subject, "主题m1");
  assert.equal(res.body_text, "您好\n\n附件见下");
  assert.equal(res.content_type, "text/html");
  assert.deepEqual(plain(res.attachments), [
    { name: "发票.pdf", size: 4096, content_type: "application/pdf", part_name: "2" },
  ]);
});

test("闭环：扩展侧的 TB 错误码能原样穿过帧协议（MESSAGE_NOT_FOUND 不被归一化成 INTERNAL）", async () => {
  const rpc = loop({
    ...ACCOUNTS,
    messages: {
      get: async () => {
        throw new Error("Message not found: nope.");
      },
      getFull: async () => ({}),
    },
  });
  await assert.rejects(
    () => invokeGetMessage(rpc, { id: "nope" }),
    (e: any) => {
      assert.equal(e.code, "MESSAGE_NOT_FOUND");
      assert.equal(e.retryable, false);
      return true;
    },
  );
});

test("闭环：标签联想走真实 tags 适配器（tags.list 被拒 → listTags 退路）", async () => {
  const rpc = loop({
    ...ACCOUNTS,
    messages: {
      tags: {
        list: async () => {
          throw new Error("Permission denied");
        },
      },
      listTags: async () => [{ key: "important", tag: "重要", color: "#FF0000" }],
      query: async () => ({ id: null, messages: [] }),
    },
  });
  const res = await invokeSearch(rpc, { tags: ["重要"] });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.messages), []);
});

test("闭环：只读一页就停时，abortList 真的穿过帧协议到达扩展（内存泄漏口子被堵上）", async () => {
  const aborted: string[] = [];
  const rpc = loop({
    ...ACCOUNTS,
    messages: {
      query: async () => ({ id: "L9", messages: [header("1")] }),
      abortList: async (id: string) => {
        aborted.push(id);
      },
    },
  });
  // 首屏 1 条已经满足 limit=1 的窗口，不会继续翻页 → listId 仍活着
  const res = await invokeSearch(rpc, { limit: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.has_more, true);
  assert.deepEqual(aborted, ["L9"], "宿主必须把未取尽的 listId 交给 TB abortList");
});

test("闭环：宿主只发白名单里的 op（扩展全部认得）", () => {
  const TBM = loadExtension({});
  const missing = [...ALLOWED_OPS].filter((op) => typeof TBM.handlers[op] !== "function");
  assert.deepEqual(missing, [], `扩展缺少 handler: ${missing.join(", ")}`);
});
