import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ALLOWED_OPS } from "../src/protocol/rpc.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

/**
 * 契约护栏（Task 2 review 的遗留防线）：
 * 宿主只允许 `ALLOWED_OPS` 里的 op，扩展必须逐个注册；反向也不允许扩展私自多开洞。
 * 两侧都读过源码文本，不依赖任何 TB 运行环境，所以能在 CI 里跑。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");

function listJsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listJsFiles(p));
    else if (ent.isFile() && ent.name.endsWith(".js")) out.push(p);
  }
  return out.sort();
}

/** 把注释替换成空格，保留字符串字面量原样（避免注释里的 "op.x": 误判）。 */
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

function matchBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) break;
        i++;
      }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 取出对象字面量顶层（depth 0）的字符串键。 */
function topLevelStringKeys(block: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < block.length; i++) {
    const c = block[i];
    if (c === '"' || c === "'" || c === "`") {
      const start = i;
      const quote = c;
      i++;
      while (i < block.length) {
        if (block[i] === "\\") {
          i += 2;
          continue;
        }
        if (block[i] === quote) break;
        i++;
      }
      const raw = block.slice(start + 1, i);
      if (depth === 0) {
        const rest = block.slice(i + 1);
        if (/^\s*:/.test(rest)) keys.push(raw);
      }
      continue;
    }
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") depth--;
  }
  return keys;
}

/**
 * 收集扩展里注册的 op。
 * 支持两种写法（与扩展实际代码一致）：
 *   TBM.handlers = { "accounts.list": ... }
 *   Object.assign(TBM.handlers, { "messages.query": ... })
 */
function extractHandlerOps(source: string): string[] {
  const masked = maskComments(source);
  const needle = "TBM.handlers";
  const ops: string[] = [];
  let from = 0;
  for (;;) {
    const at = masked.indexOf(needle, from);
    if (at === -1) break;
    const open = masked.indexOf("{", at + needle.length);
    if (open === -1) break;
    const between = masked.slice(at + needle.length, open);
    // 只认 "TBM.handlers =" / "Object.assign(TBM.handlers, {" 这两种紧跟对象字面量的形态；
    // "TBM.handlers[req.op]" 之类访问会被 `between` 里的非空白字符挡掉。
    if (!/^[\s=,]*$/.test(between)) {
      from = at + needle.length;
      continue;
    }
    const close = matchBrace(masked, open);
    if (close === -1) break;
    ops.push(...topLevelStringKeys(masked.slice(open + 1, close)));
    from = close + 1;
  }
  return ops;
}

const sources = listJsFiles(EXT_DIR).map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
const registered = new Set(sources.flatMap((s) => extractHandlerOps(s.text)));

test("扩展存在且能解析出 handler 注册表", () => {
  assert.ok(sources.length > 0, `未找到 extension/**/*.js（${EXT_DIR}）`);
  assert.ok(registered.size > 0, "没解析出任何 TBM.handlers 注册：解析器或扩展代码结构已变");
});

test("ALLOWED_OPS 的每个 op 都在扩展里有 handler（否则宿主调用必然 BAD_REQUEST）", () => {
  const missing = [...ALLOWED_OPS].filter((op) => !registered.has(op));
  assert.deepEqual(missing, [], `扩展缺少 handler: ${missing.join(", ")}`);
});

test("扩展注册的 op 都在 ALLOWED_OPS 里（不允许扩展私开宿主不认的洞）", () => {
  const extra = [...registered].filter((op) => !ALLOWED_OPS.has(op));
  assert.deepEqual(extra, [], `扩展多注册了宿主不认的 op: ${extra.join(", ")}`);
});

/**
 * 反向护栏：Task 6 把 messages 的四个读 op 换成了真实实现，Task 7 又把 getAttachmentFile
 * 换成了真实实现，其余 op 仍是占位。
 * 静态读源码断言，避免有人在后续任务里把真实实现又改回 notImplemented 而没人发现
 * （ops-coverage 只查「有没有注册」，不查「注册的是不是空壳」）。
 */
test("messages 适配器：已实现的 op 不是占位，占位只剩 listAttachments", () => {
  const file = path.join(EXT_DIR, "adapters", "messages.js");
  assert.ok(fs.existsSync(file), `找不到 ${file}`);
  const src = maskComments(fs.readFileSync(file, "utf8"));
  const placeholderOps = [...src.matchAll(/notImplemented\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(placeholderOps.length > 0, "没解析到任何占位 op：解析器或写法已变，护栏空转");
  const implementedOps = [
    "messages.query",
    "messages.continueList",
    "messages.abortList",
    "messages.getFull",
    "messages.tags.list",
    "messages.getAttachmentFile",
    // Task 8：写能力换成了真实实现，不能再退回占位
    "messages.update",
    "messages.move",
    "messages.delete",
    "messages.saveMessage",
    // 发信与工具开关（Task 4）
    "messages.sendMessage",
  ];
  const regressed = implementedOps.filter((op) => placeholderOps.includes(op));
  assert.deepEqual(regressed, [], `已实现的 op 退回占位了: ${regressed.join(", ")}`);
  const allowed = new Set(["messages.listAttachments"]);
  const unexpected = placeholderOps.filter((op) => !allowed.has(op));
  assert.deepEqual(unexpected, [], `出现了任务外的占位 op: ${unexpected.join(", ")}`);
});

test("解析器能看懂两种注册写法（自证，不算业务断言）", () => {
  assert.deepEqual(extractHandlerOps('TBM.handlers = { "a.b": (x) => x, "c.d": 1 };').sort(), ["a.b", "c.d"]);
  assert.deepEqual(extractHandlerOps('Object.assign(TBM.handlers, {\n "e.f": () => 1,\n});'), ["e.f"]);
  // 注释里的 key 不算注册；访问表达式不产生误报
  assert.deepEqual(extractHandlerOps('// "z.z": 1\nconst h = TBM.handlers[req.op]; if (!h) { return 1; }'), []);
});

// ---- manifest 硬约束（真机加载前先静态兜住） ----
const EXPECTED_PERMISSIONS = [
  "nativeMessaging",
  "storage",
  "messagesRead",
  "messagesUpdate",
  "messagesMove",
  "messagesDelete",
  "messagesTags",
  "messages.save",
  "accountsRead",
  "addressBooks",
] as const;

const manifestPath = path.join(EXT_DIR, "manifest.json");
const manifestRaw = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : "";
const manifest = manifestRaw ? JSON.parse(manifestRaw) : ({} as any);

test("manifest 的预授予权限恰好是那 10 个（messages.send 是可选权限，见下一条）", () => {
  assert.deepEqual([...manifest.permissions].sort(), [...EXPECTED_PERMISSIONS].sort());
  const forbidden = manifest.permissions.filter((p: string) => /compose/i.test(p));
  assert.deepEqual(forbidden, [], `出现了撰写发信权限: ${forbidden.join(", ")}`);
  const sendPerms = manifest.permissions.filter((p: string) => /send/i.test(p));
  assert.deepEqual(sendPerms, [], "messages.send 是 OptionalOnlyPermission，不能放进 permissions");
});

test("messages.send 只能出现在 optional_permissions（TB 要求运行时用户手势授权）", () => {
  assert.deepEqual(manifest.optional_permissions, ["messages.send"]);
  const forbidden = (manifest.optional_permissions ?? []).filter((p: string) => /compose/i.test(p));
  assert.deepEqual(forbidden, [], `出现了撰写发信权限: ${forbidden.join(", ")}`);
});

test("manifest 是 MV2 + persistent background + 固定 gecko id", () => {
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.background?.persistent, true);
  assert.equal(manifest.browser_specific_settings?.gecko?.id, "tbmail-mcp@local");
});

test("background.scripts 顺序：rpc.js 最先、background.js 最后，且文件都存在", () => {
  const scripts: string[] = manifest.background?.scripts ?? [];
  assert.equal(scripts[0], "rpc.js");
  assert.equal(scripts[scripts.length - 1], "background.js");
  for (const s of scripts) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, s)), `manifest 引用了不存在的脚本: ${s}`);
  }
});

/**
 * 收集扩展实际抛/回的错误码。
 * 扩展的真实写法是 TBM.error("BAD_REQUEST", ...)（rpc.js 里的 TBM.error）和
 * 返回对象里的 code: "..."，两种都要抓；只抓 code: 会 0 匹配、导致「未用错码」断言恒真。
 * 先屏蔽注释，避免注释里举反例的字符串被当成真用法。
 */
function collectErrorCodes(source: string): Set<string> {
  const masked = maskComments(source);
  const used = new Set<string>();
  const patterns = [
    /\berror\(\s*["']([A-Z_]+)["']/g, // TBM.error("BAD_REQUEST", ...) / error('X')
    /\bcode:\s*["']([A-Z_]+)["']/g, // { code: "BAD_REQUEST" } 直接回包
  ];
  for (const re of patterns) {
    for (const m of masked.matchAll(re)) used.add(m[1]);
  }
  return used;
}

test("错误码收集器认得真实写法（自证，不算业务断言）", () => {
  assert.deepEqual([...collectErrorCodes('TBM.error("BAD_REQUEST", "x");')], ["BAD_REQUEST"]);
  assert.deepEqual([...collectErrorCodes('const e = Object.assign(new Error("x"), { code: "FOLDER_NOT_FOUND" });')], [
    "FOLDER_NOT_FOUND",
  ]);
  // 注释里的反例、以及名字里含 error 的其它函数都不能被当成错误码用法
  assert.deepEqual([...collectErrorCodes('// TBM.error("WAT_BAD", "x")\nnormalizeError("WAT_BAD2");')], []);
});

test("扩展只使用宿主认识的 10 个错误码（未知异常归一化为 INTERNAL）", () => {
  const used = new Set<string>(sources.flatMap((s) => [...collectErrorCodes(s.text)]));
  // 关键：先断言确实抓到了东西，否则下面的 ⊆ 断言会因为空集而恒真（假绿）。
  assert.ok(used.size > 0, "没从 extension/**/*.js 抓到任何错误码：收集器或扩展写法已变，护栏空转");
  const unknown = [...used].filter((c) => !(ERROR_CODES as readonly string[]).includes(c));
  assert.deepEqual(unknown, [], `扩展用到了宿主不认的错误码: ${unknown.join(", ")}`);
});
