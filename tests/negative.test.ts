import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ALLOWED_OPS } from "../src/protocol/rpc.ts";
import { registerAllTools } from "../src/tools/index.ts";

/**
 * 负向护栏（Task 8）：把「不能做的事」变成会红的断言。
 *
 * 三条：
 *  1) 白名单与工具集里都不存在任何发信能力——这是产品底线，不靠评审记忆；
 *  2) `tools/list` 恰好是那 10 个工具（多一个少一个都红）；
 *  3) 源码级扫描：扩展与宿主里不出现永久删除/发信调用（注释不算，
 *     因为注释正是我们写「绝不传 xxx」的地方）。
 */

const ROOT = path.resolve(import.meta.dirname, "..");

const EXPECTED_TOOLS = [
  "create_draft",
  "delete_message",
  "get_attachment",
  "get_message",
  "list_folders",
  "mark_read",
  "move_message",
  "search_addressbook",
  "search_messages",
  "set_tags",
].sort();

function registeredToolNames(): string[] {
  const names: string[] = [];
  const fakeMcp = {
    registerTool: (name: string) => {
      names.push(name);
      return { remove() {} };
    },
  } as any;
  const fakeRpc = { request: async () => ({}) } as any;
  registerAllTools(fakeMcp, fakeRpc);
  return names.sort();
}

// ---------- 白名单 ----------

test("白名单不含任何发信 op", () => {
  for (const op of ALLOWED_OPS) assert.doesNotMatch(op, /send/i, `白名单里出现了发信 op: ${op}`);
});

test("白名单里删信 op 只有 messages.delete，没有「永久删除」专用 op", () => {
  const deleteOps = [...ALLOWED_OPS].filter((op) => /delet/i.test(op));
  assert.deepEqual(deleteOps, ["messages.delete"]);
});

// ---------- 工具集 ----------

test("注册的工具集恰为 10 个，且不含 send_message", () => {
  const names = registeredToolNames();
  assert.deepEqual(names, EXPECTED_TOOLS);
  assert.equal(names.includes("send_message"), false);
  assert.deepEqual(
    names.filter((n) => /send|compose|reply/i.test(n)),
    [],
    "任何发信/撰写类工具都不得出现",
  );
});

test("工具集护栏自己会红（自证：少一个、多一个都能被 deepEqual 抓到）", () => {
  const names = registeredToolNames();
  assert.notDeepEqual(names.slice(0, -1), EXPECTED_TOOLS);
  assert.notDeepEqual([...names, "send_message"].sort(), EXPECTED_TOOLS);
});

// ---------- 源码级扫描 ----------

function maskComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (c === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  ";
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < src.length) {
        const d = src[i];
        out += d;
        if (d === "\\") {
          out += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        i++;
        if (d === quote) break;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * 禁用写法。刻意保留字符串字面量（不 mask 引号内容）：
 * 真正的违规既可能长成 `{ deletePermanently: true }`，也可能长成
 * `{ ["deletePermanently"]: true }`，把字符串一起扫才堵得住。
 * 代价是注释里也不能写这些词——所以 maskComments 把注释整段抹掉。
 */
const FORBIDDEN: Array<[label: string, re: RegExp]> = [
  ["永久删除选项", /\bdeletePermanently\b/],
  ["发信 API", /\bmessages\.send(Message)?\b/],
  ["撰写发信 API", /\bcompose\.send(Message)?\b/],
];

function scanSource(src: string): string[] {
  const code = maskComments(src);
  const hits: string[] = [];
  for (const [label, re] of FORBIDDEN) {
    const m = code.match(re);
    if (m) hits.push(`${label}: ${m[0]}`);
  }
  return hits;
}

function collectFiles(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFiles(p, ext));
    else if (ent.isFile() && ent.name.endsWith(ext)) out.push(p);
  }
  return out.sort();
}

const SCANNED = [
  ...collectFiles(path.join(ROOT, "extension"), ".js"),
  ...collectFiles(path.join(ROOT, "src"), ".ts"),
];

test("扫描器自己认得违规写法（自证，避免空转成假绿）", () => {
  assert.deepEqual(scanSource("await messenger.messages.delete(ids, { deletePermanently: true });"), [
    "永久删除选项: deletePermanently",
  ]);
  assert.deepEqual(scanSource('const o = { ["deletePermanently"]: true };'), [
    "永久删除选项: deletePermanently",
  ]);
  assert.deepEqual(scanSource("await messenger.messages.sendMessage(details);"), ["发信 API: messages.sendMessage"]);
  assert.deepEqual(scanSource("await browser.compose.send(tabId);"), ["撰写发信 API: compose.send"]);
  // 注释里写反例不算违规；saveMessage 不能被误判成 sendMessage
  assert.deepEqual(scanSource("// 绝不传 deletePermanently，也不调 messages.sendMessage"), []);
  assert.deepEqual(scanSource("await messenger.messages.saveMessage(details, { mode: 'draft' });"), []);
  assert.deepEqual(scanSource("const x = 1; // messages.send 在注释里"), []);
});

test("extension/ 与 src/ 里不存在永久删除/发信写法", () => {
  assert.ok(SCANNED.length > 10, `扫描面太小，护栏可能空转（只有 ${SCANNED.length} 个文件）`);
  const violations = SCANNED.flatMap((file) =>
    scanSource(fs.readFileSync(file, "utf8")).map((hit) => `${path.relative(ROOT, file)} → ${hit}`),
  );
  assert.deepEqual(violations, [], `出现了禁用的永久删除/发信写法:\n${violations.join("\n")}`);
});

test("扫描面确实包含写能力的两处关键文件（避免删文件后护栏静默失效）", () => {
  const rel = SCANNED.map((f) => path.relative(ROOT, f).replace(/\\/g, "/"));
  for (const must of ["extension/adapters/messages.js", "src/tools/write.ts", "src/tools/index.ts"]) {
    assert.ok(rel.includes(must), `扫描面缺少 ${must}`);
  }
});
