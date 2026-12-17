import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { encodeFrame, FrameDecoder, type Frame } from "../src/protocol/frames.ts";
import { startHttp } from "../src/bridge/http.ts";
import { BridgeError } from "../src/protocol/errors.ts";
import { RpcClient } from "../src/protocol/rpc.ts";
import { FileLogger } from "../src/bridge/log.ts";
import { createBridgeServer } from "../src/bridge/server.ts";
import { DEFAULT_SWITCHES, TOOL_NAMES } from "../src/bridge/settings.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
/** 假扩展的默认开关快照应答（10 开 1 关）。 */
const SETTINGS_DATA = { tools: { ...DEFAULT_SWITCHES } };

/** 与 token.ts 的 TOKEN_PATTERN 一致：32 字节 base64url。 */
const TOKEN = crypto.randomBytes(32).toString("base64url");
const AUTH = `Bearer ${TOKEN}`;

type Bridge = {
  child: ChildProcessWithoutNullStreams;
  dir: string;
  tokenFile: string;
  portFile: string;
  logFile: string;
  port: Promise<number>;
};

const liveChildren = new Set<ChildProcessWithoutNullStreams>();

/** 拉起真进程：port 0 让内核分配，真实端口由进程写进 port-file。 */
function bootBridge(opts: { tokenFileContent?: string | null; env?: Record<string, string> } = {}): Bridge {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-e2e-"));
  const tokenFile = path.join(dir, "token");
  const portFile = path.join(dir, "port");
  const logFile = path.join(dir, "b.log");

  const content = opts.tokenFileContent === undefined ? AUTH : opts.tokenFileContent;
  if (content !== null) fs.writeFileSync(tokenFile, content);

  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "src/bridge/main.ts",
      "--port",
      "0",
      "--port-file",
      portFile,
      "--token-file",
      tokenFile,
      "--log-file",
      logFile,
    ],
    { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...opts.env } },
  );
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  // 宿主崩溃后再往 stdin 写会发 EPIPE；没有监听器会把测试进程一起带走。
  child.stdin.on("error", () => {});

  const bridge: Bridge = { child, dir, tokenFile, portFile, logFile, port: waitPort(portFile, child) };
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
  bridge.port = waitPort(portFile, child).catch((e: Error) => {
    throw new Error(`${e.message}\n宿主 stderr:\n${stderr || "(空)"}`);
  });
  return bridge;
}

async function waitPort(portFile: string, child: ChildProcessWithoutNullStreams): Promise<number> {
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`bridge 提前退出，code=${child.exitCode}`);
    if (fs.existsSync(portFile)) {
      const raw = fs.readFileSync(portFile, "utf8").trim();
      if (raw) return Number(raw);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("bridge 未在 5s 内写出 port 文件");
}

/** 干净停进程：先关 stdin（优雅路径），超时才 SIGKILL。不留僵尸、不留临时目录。 */
async function stopBridge(b: Bridge): Promise<void> {
  const { child, dir } = b;
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin.end();
    await waitExit(child, 3000).catch(() => {
      child.kill();
      return waitExit(child, 3000);
    });
  }
  liveChildren.delete(child);
  fs.rmSync(dir, { recursive: true, force: true });
}

function waitExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`进程 ${ms}ms 内未退出`)), ms);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** SSE（默认）与 JSON 两种响应都要能解析出 JSON-RPC 结果。 */
function parseRpc(text: string): Record<string, any> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("空响应体");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);

  const messages: Record<string, any>[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload) messages.push(JSON.parse(payload));
  }
  const withId = messages.find((m) => m.id !== undefined && m.id !== null);
  if (!withId) throw new Error(`响应中没有 JSON-RPC 结果: ${trimmed.slice(0, 300)}`);
  return withId;
}

/** 工具返回的是「文本里套 JSON」，必须解析到内层才能断言业务字段。 */
function toolPayload(rpc: Record<string, any>): Record<string, any> {
  const content = rpc.result?.content;
  assert.ok(Array.isArray(content) && content.length > 0, `响应缺少 content: ${JSON.stringify(rpc)}`);
  assert.equal(content[0].type, "text");
  return JSON.parse(content[0].text);
}

function mcpPost(
  port: number,
  body: unknown,
  opts: { sessionId?: string; auth?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (opts.auth !== null) headers.authorization = opts.auth ?? AUTH;
  if (opts.sessionId) headers["mcp-session-id"] = opts.sessionId;

  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "tbmail-e2e", version: "1.0.0" },
  },
};

async function handshake(port: number): Promise<string> {
  const init = await mcpPost(port, INIT);
  assert.equal(init.status, 200, "initialize 应返回 200");
  const sid = init.headers.get("mcp-session-id");
  assert.ok(sid, "应返回 mcp-session-id");
  await init.text();

  const notified = await mcpPost(port, { jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId: sid });
  assert.equal(notified.status, 202, "notifications/initialized 应返回 202");
  await notified.text();
  return sid;
}

test("鉴权门禁：无 token / 错 token 返回 401，且不泄漏细节", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const noAuth = await mcpPost(port, INIT, { auth: null });
  assert.equal(noAuth.status, 401);
  const noAuthBody = await noAuth.text();
  assert.doesNotMatch(noAuthBody, /token/i, "401 响应体不得回显 token 相关细节");
  assert.ok(noAuthBody.length < 200, "401 响应体应保持极简");

  const wrongAuth = await mcpPost(port, INIT, { auth: "Bearer definitely-not-the-token" });
  assert.equal(wrongAuth.status, 401);
  await wrongAuth.text();

  const ok = await mcpPost(port, INIT);
  assert.equal(ok.status, 200);
  assert.ok(ok.headers.get("mcp-session-id"), "应返回 mcp-session-id（头名大小写不敏感）");
  await ok.text();

  // 日志里绝不能出现 token 明文
  const log = fs.readFileSync(b.logFile, "utf8");
  assert.ok(log.length > 0, "应写出日志");
  assert.doesNotMatch(log, new RegExp(TOKEN), "日志不得包含 token");
});

test("/healthz 只暴露 ok 与 connected 布尔，不带邮件内容", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["connected", "ok"]);
  assert.equal(body.ok, true);
  assert.equal(body.connected, false, "扩展未 hello 时应为 false");

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const connected = await pollHealthz(port, (v) => v.connected === true);
  assert.equal(connected.ok, true);
  assert.equal(connected.connected, true, "扩展 hello 后应为 true");
});

async function pollHealthz(port: number, pred: (v: any) => boolean): Promise<any> {
  for (let i = 0; i < 100; i++) {
    const body = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    if (pred(body)) return body;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("healthz 状态未在预期时间内收敛");
}

test("模拟扩展回包：tools/list 暴露三个读工具，tools/call 走通 RPC", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  // 假扩展：记录宿主发来的 req，并按 id 回固定 res
  const dec = new FrameDecoder();
  const seen: Frame[] = [];
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      seen.push(f);
      if (f.t === "req") {
        const data = f.op === "settings.get" ? SETTINGS_DATA : [{ id: "acc1", name: "测试账户", folders: [] }];
        b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data }));
      }
    }
  });

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const sid = await handshake(port);

  const list = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid });
  assert.equal(list.status, 200);
  const listRpc = parseRpc(await list.text());
  const names = (listRpc.result?.tools ?? []).map((x: any) => x.name);
  assert.ok(names.includes("list_folders"), `tools/list 应包含 list_folders，实际: ${names}`);
  assert.ok(names.includes("search_messages"), `tools/list 应包含 search_messages，实际: ${names}`);
  assert.ok(names.includes("get_message"), `tools/list 应包含 get_message，实际: ${names}`);
  assert.ok(!names.includes("send_message"), "本阶段不得出现 send_message");

  const call = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_folders", arguments: {} } },
    { sessionId: sid },
  );
  assert.equal(call.status, 200);
  const callRpc = parseRpc(await call.text());
  assert.notEqual(callRpc.result?.isError, true, "工具调用不应报错");
  const payload = toolPayload(callRpc);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.accounts, [{ id: "acc1", name: "测试账户", folders: [] }]);

  const reqs = seen.filter(
    (f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op !== "settings.get",
  );
  assert.ok(reqs.length > 0, "扩展侧应收到 req 帧");
  assert.equal(reqs[0].op, "accounts.list", `应走 accounts.list，实际 ${reqs[0].op}`);
});

test("MCP 线路上 search_messages / get_message 的入参与回包契约（模拟扩展按 op 回包）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const dec = new FrameDecoder();
  const seen: Frame[] = [];
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      seen.push(f);
      if (f.t !== "req") continue;
      let data: unknown = null;
      if (f.op === "settings.get") {
        data = SETTINGS_DATA;
      } else if (f.op === "messages.query") {
        data = {
          listId: null,
          messages: [
            {
              id: "m1",
              subject: "发票 2026-01",
              author: "财务部 <fin@example.com>",
              date: "2026-01-02T03:04:05.000Z",
              read: false,
              flagged: true,
              tags: ["important"],
              size: 2048,
              folder: { path: "/INBOX" },
            },
          ],
        };
      } else if (f.op === "messages.getFull") {
        data = {
          id: "m1",
          subject: "发票 2026-01",
          author: "财务部 <fin@example.com>",
          recipients: ["me@example.com"],
          ccList: [],
          date: "2026-01-02T03:04:05.000Z",
          contentType: "text/html",
          body: "<p>报销单见附件。</p><p>金额 &yen;1,00</p>",
          attachments: [{ name: "发票.pdf", size: 4096, contentType: "application/pdf", partName: "2" }],
        };
      } else if (f.op === "messages.tags.list") {
        data = [{ key: "important", tag: "重要", color: "#FF0000" }];
      } else {
        data = [];
      }
      b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data }));
    }
  });

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const sid = await handshake(port);

  const search = await mcpPost(
    port,
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "search_messages", arguments: { subject: "发票", tags: ["重要"], limit: 5 } },
    },
    { sessionId: sid },
  );
  assert.equal(search.status, 200);
  const searchPayload = toolPayload(parseRpc(await search.text()));
  assert.equal(searchPayload.ok, true);
  assert.equal(searchPayload.total_exact, true);
  assert.equal(searchPayload.has_more, false);
  assert.equal(searchPayload.messages[0].id, "m1");
  assert.equal(searchPayload.messages[0].folder_path, "/INBOX");

  const queryReq = seen.find((f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op === "messages.query");
  assert.ok(queryReq, "扩展侧应收到 messages.query");
  const q = queryReq.args as any;
  assert.equal(q.queryInfo.subject, "发票");
  assert.equal(q.queryInfo.messagesPerPage, 5);
  assert.deepEqual(q.queryInfo.tags, { tags: { important: true }, mode: "all" }, "标签必须换成 key");
  assert.equal("returnMessageListId" in q.queryInfo, false);

  const get = await mcpPost(
    port,
    {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_message", arguments: { id: "m1", max_body_chars: 1000 } },
    },
    { sessionId: sid },
  );
  assert.equal(get.status, 200);
  const getPayload = toolPayload(parseRpc(await get.text()));
  assert.equal(getPayload.ok, true);
  assert.equal(getPayload.body_text, "报销单见附件。\n\n金额 ¥1,00", "HTML 必须转纯文本");
  assert.deepEqual(getPayload.attachments, [
    { name: "发票.pdf", size: 4096, content_type: "application/pdf", part_name: "2" },
  ]);

  const fullReq = seen.find((f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op === "messages.getFull");
  assert.equal((fullReq?.args as any).messageId, "m1");
});

test("MCP 线路：number 形式 id 能搜到、能读出、能回传（真机 TB 159 回归）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  // 真机现象：MessageHeader.id 是 number。这里让假扩展完全按 number 回包，
  // 再用「用户/模型实际会发的东西」去调——曾在这里收到 -32602 "expected string, received number"。
  const dec = new FrameDecoder();
  const seen: Frame[] = [];
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      seen.push(f);
      if (f.t !== "req") continue;
      let data: unknown = [];
      if (f.op === "settings.get") {
        data = SETTINGS_DATA;
      } else if (f.op === "messages.query") {
        data = {
          listId: null,
          messages: [{ id: 1, subject: "s1", author: "a <a@b.c>", date: "2026-01-01T00:00:00.000Z", folder: { path: "/INBOX" } }],
        };
      } else if (f.op === "messages.getFull") {
        data = { id: 1, subject: "s1", contentType: "text/plain", body: "hi" };
      } else if (f.op === "messages.update") {
        data = {};
      } else if (f.op === "messages.delete") {
        data = {};
      }
      b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data }));
    }
  });

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const sid = await handshake(port);

  const search = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "search_messages", arguments: {} } },
    { sessionId: sid },
  );
  assert.equal(search.status, 200);
  const searchPayload = toolPayload(parseRpc(await search.text()));
  assert.equal(searchPayload.messages[0].id, 1, "回包 id 必须保持 TB 原生类型（number）");
  assert.equal(typeof searchPayload.messages[0].id, "number");

  // 关键回归：把刚拿到的 number id 原样传回 get_message
  const get = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "get_message", arguments: { id: 1 } } },
    { sessionId: sid },
  );
  assert.equal(get.status, 200);
  const getRpc = parseRpc(await get.text());
  assert.equal(getRpc.error, undefined, `number id 不应在校验层被拒: ${JSON.stringify(getRpc.error)}`);
  const getPayload = toolPayload(getRpc);
  assert.equal(getPayload.ok, true);
  assert.equal(getPayload.id, 1, "get_message 回包的 id 也要保持 number");
  const fullReq = seen.find((f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op === "messages.getFull");
  assert.equal(typeof (fullReq?.args as any).messageId, "number", "发给扩展的 messageId 不能被 String() 化");
  assert.equal((fullReq?.args as any).messageId, 1);

  // 写工具同理：ids 里的 number 不能被拒，也不能被转成字符串
  const markRead = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "mark_read", arguments: { ids: [1], read: true } } },
    { sessionId: sid },
  );
  const markRpc = parseRpc(await markRead.text());
  assert.equal(markRpc.error, undefined, `ids 里的 number 不应被拒: ${JSON.stringify(markRpc.error)}`);
  assert.equal(toolPayload(markRpc).ok, true);
  const updateReq = seen.find((f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op === "messages.update");
  assert.equal((updateReq?.args as any).messageId, 1);
  assert.equal(typeof (updateReq?.args as any).messageId, "number");

  const del = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "delete_message", arguments: { ids: [1] } } },
    { sessionId: sid },
  );
  const delRpc = parseRpc(await del.text());
  assert.equal(delRpc.error, undefined);
  assert.equal(toolPayload(delRpc).ok, true);
  const deleteReq = seen.find((f): f is Extract<Frame, { t: "req" }> => f.t === "req" && f.op === "messages.delete");
  assert.deepEqual((deleteReq?.args as any).messageIds, [1]);

  // string 形式 id 同样不能坏（老账户/其它版本可能是字符串）
  const getString = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "get_message", arguments: { id: "1" } } },
    { sessionId: sid },
  );
  assert.equal(toolPayload(parseRpc(await getString.text())).ok, true);
});

test("扩展未连接时 tools/call 返回业务错误而不是崩溃", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;
  const sid = await handshake(port);

  const call = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_folders", arguments: {} } },
    { sessionId: sid },
  );
  assert.equal(call.status, 200);
  const payload = toolPayload(parseRpc(await call.text()));
  // 扩展从未 hello → 开关快照未加载 → fail-closed：一律 TOOL_DISABLED，不会触达扩展
  assert.equal(payload.ok, false);
  assert.equal(payload.code, "TOOL_DISABLED");
  assert.equal(payload.retryable, false);
});

test("只监听 127.0.0.1：本机非回环地址连不上", async (t) => {
  const external = Object.values(os.networkInterfaces())
    .flat()
    .find((i): i is os.NetworkInterfaceInfo => !!i && i.family === "IPv4" && !i.internal);
  if (!external) {
    t.skip("没有非回环 IPv4 地址，跳过");
    return;
  }

  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const reachable = await tryConnect(external.address, port);
  assert.equal(reachable, false, `不得在 ${external.address}:${port} 上可达`);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200, "回环仍应可用");
});

function tryConnect(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

test("心跳：宿主定期发 ping，并对扩展的 ping 回 pong", async (t) => {
  const b = bootBridge({ env: { TBMAIL_HEARTBEAT_MS: "40" } });
  t.after(() => stopBridge(b));
  await b.port;

  const dec = new FrameDecoder();
  const seen: Frame[] = [];
  b.child.stdout.on("data", (chunk: Buffer) => seen.push(...dec.push(chunk)));

  for (let i = 0; i < 100 && !seen.some((f) => f.t === "ping"); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(seen.some((f) => f.t === "ping"), "宿主应主动发出心跳 ping");

  const before = seen.length;
  b.child.stdin.write(encodeFrame({ t: "ping" }));
  for (let i = 0; i < 100 && !seen.slice(before).some((f) => f.t === "pong"); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(seen.slice(before).some((f) => f.t === "pong"), "收到扩展 ping 应回 pong");
});

test("stdin 结束即优雅退出（exit 0），不留僵尸进程", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;
  assert.ok(port > 0);

  b.child.stdin.end();
  const code = await waitExit(b.child, 5000);
  assert.equal(code, 0, "stdin 关闭后应以 0 退出");
  assert.equal(b.child.killed, false, "应是自然退出而非被 kill");
});

test("token 文件不可用时失败关闭：/mcp 一律 403，绝不无凭据放行", async (t) => {
  const b = bootBridge({ tokenFileContent: null }); // 文件根本不存在
  t.after(() => stopBridge(b));
  const port = await b.port;

  const res = await mcpPost(port, INIT, { auth: "Bearer " });
  assert.equal(res.status, 403);
  const body = await res.text();
  assert.doesNotMatch(body, /token/i, "403 响应体不得泄漏路径或细节");

  const withEmpty = await mcpPost(port, INIT, { auth: null });
  assert.equal(withEmpty.status, 403, "无凭据配置时连空 Authorization 也不得放行");
  await withEmpty.text();

  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200, "健康检查仍应可用");
});

test("flag 缺值：`--port` 在末尾时必须报错退出（exit 1），不静默回退默认端口", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-arg-"));
  const logFile = path.join(dir, "b.log");
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "src/bridge/main.ts", "--log-file", logFile, "--port"],
    { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin.on("error", () => {});
  try {
    const code = await waitExit(child, 5000);
    assert.equal(code, 1, "缺值的 flag 必须以 1 退出");
    const log = fs.readFileSync(logFile, "utf8");
    assert.match(log, /--port 缺少取值/, `日志应写明缺值，实际: ${log}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("host 守卫：startHttp 拒绝非 127.0.0.1（不靠调用方自律）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-host-"));
  const logger = new FileLogger(path.join(dir, "b.log"));
  const rpc = new RpcClient(() => {});
  try {
    for (const host of ["0.0.0.0", "::", "127.0.0.2"]) {
      // 若守卫失效（变异注入），startHttp 会真的监听成功：必须关掉，否则测试进程挂住。
      const outcome = await startHttp({
        createServer: () => {
          throw new Error("守卫应在装配 server 之前生效");
        },
        rpc,
        token: TOKEN,
        port: 0,
        host,
        logger,
      }).then(
        (handle) => ({ ok: true as const, handle }),
        (e: unknown) => ({ ok: false as const, e }),
      );

      if (outcome.ok) {
        await outcome.handle.close();
        assert.fail(`host=${host} 应抛 BAD_REQUEST，但真的监听了`);
      }
      assert.ok(outcome.e instanceof BridgeError, `host=${host} 应抛 BridgeError，实际: ${String(outcome.e)}`);
      assert.equal(outcome.e.code, "BAD_REQUEST", `host=${host} 错误码应为 BAD_REQUEST`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("会话隔离：两次独立 initialize 都返回 200，session id 不同（客户端重启重连）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const first = await mcpPost(port, INIT);
  assert.equal(first.status, 200);
  const sid1 = first.headers.get("mcp-session-id");
  await first.text();
  assert.ok(sid1, "第一个会话应返回 mcp-session-id");

  // 关键场景：同一个宿主进程上再来一次 initialize（MCP 客户端重启后重连）。
  const second = await mcpPost(port, INIT);
  assert.equal(second.status, 200, "第二个会话必须能建立；单 transport 时代这里会是 400");
  const sid2 = second.headers.get("mcp-session-id");
  await second.text();
  assert.ok(sid2, "第二个会话应返回 mcp-session-id");
  assert.notEqual(sid1, sid2, "两个会话的 session id 必须不同");
});

test("会话隔离：新会话建立后，旧 session id 仍可调 tools/list", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const dec = new FrameDecoder();
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      if (f.t === "req" && f.op === "settings.get") {
        b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data: SETTINGS_DATA }));
      }
    }
  });
  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));

  const sid1 = await handshake(port);
  const sid2 = await handshake(port);
  assert.notEqual(sid1, sid2, "两个会话应是独立实例");

  let names: string[] = [];
  for (let i = 0; i < 100; i++) {
    const list = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid1 });
    assert.equal(list.status, 200, "旧会话在新会话建立后不得被踢掉");
    names = (parseRpc(await list.text()).result?.tools ?? []).map((x: any) => x.name);
    if (names.includes("list_folders")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(names.includes("list_folders"), `旧会话的 tools/list 应正常，实际: ${names}`);
});

test("不带 session id 的业务请求返回 400（不是 500、不崩溃）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const call = await mcpPost(port, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "list_folders", arguments: {} },
  });
  assert.equal(call.status, 400);
  const body = await call.text();
  assert.match(body, /mcp-session-id/i, `400 应指出缺少 session id，实际: ${body}`);

  // 进程仍然健康：随后正常 initialize 必须成功。
  assert.equal((await mcpPost(port, INIT)).status, 200, "400 之后服务应仍然可用");
});

function mcpDelete(port: number, sessionId: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "DELETE",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: AUTH,
      "mcp-session-id": sessionId,
    },
  });
}

/** 裸 TCP 请求：用来声明一个巨大的 Content-Length（fetch 不允许伪造）。 */
function rawRequest(port: number, head: string, body: string = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.write(head);
      if (body) socket.write(body);
    });
    let buf = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(buf);
    };
    socket.setTimeout(5000, () => (buf ? done() : reject(new Error("raw 请求超时"))));
    socket.on("data", (c: Buffer) => (buf += c.toString("utf8")));
    socket.on("end", done);
    socket.on("close", done);
    // 服务端提前 413 并关闭连接时，客户端可能先收到 EPIPE；已拿到的响应仍然有效。
    socket.on("error", (e: Error) => (buf ? done() : reject(e)));
  });
}

async function waitForLog(logFile: string, pattern: RegExp, ms = 4000): Promise<string> {
  for (let i = 0; i < ms / 25; i++) {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    if (pattern.test(log)) return log;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`日志未在 ${ms}ms 内匹配 ${pattern}：\n${fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "(无日志)"}`);
}

test("DELETE /mcp 结束会话后，同一 session id 再用 → 404", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;
  const sid = await handshake(port);

  const del = await mcpDelete(port, sid);
  assert.equal(del.status, 200, `DELETE 应成功，实际 ${del.status}`);
  await del.text();

  const reuse = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid });
  assert.equal(reuse.status, 404, "DELETE 之后的旧 sid 必须 404");
  await reuse.text();
  assert.match(fs.readFileSync(b.logFile, "utf8"), new RegExp(`mcp session ${sid} closed`), "onclose 应清掉会话");
});

test("空闲 TTL：超过 TTL 未活动的会话被清扫，再用即 404", async (t) => {
  // 80ms TTL 是测试缝隙，生产默认 30 分钟。
  const b = bootBridge({ env: { TBMAIL_SESSION_TTL_MS: "80" } });
  t.after(() => stopBridge(b));
  const port = await b.port;
  const sid = await handshake(port);

  // 刚握手完仍然可用（证明不是一开始就没了）
  const fresh = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid });
  assert.equal(fresh.status, 200, "TTL 内应仍然可用");
  await fresh.text();

  const log = await waitForLog(b.logFile, new RegExp(`evict session=${sid} reason=idle`));
  assert.match(log, /reason=idle/);
  assert.doesNotMatch(log, new RegExp(TOKEN), "日志不得包含 token");

  const stale = await mcpPost(port, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, { sessionId: sid });
  assert.equal(stale.status, 404, "被 TTL 清扫的 sid 必须 404");
  await stale.text();

  // 清扫完服务仍健康：新会话照常可建。
  assert.ok(await handshake(port), "TTL 清扫后仍应能新建会话");
});

test("在飞长请求不被 TTL 清扫误杀（请求开始即刷新存活时间）", async (t) => {
  // 为什么是这组参数（时间线推导，TTL=1200ms）：
  //  - 清扫定时器的相位锚在服务启动（≈ 测试拿到端口那一刻），会话随后建立；设 Δ = 会话建立
  //    晚于定时器起点的毫秒数（实测几毫秒到几十毫秒，上限取 600ms 做余量）。
  //  - 清扫只在 tick 且 `now - lastSeen >= TTL` 时才淘汰，所以 tick 网格是
  //    H+1200-Δ、H+2400-Δ…，**最早可能淘汰**的是 H+2400-Δ（Δ<600 时它晚于请求开始）。
  //  - 空闲 1800ms 后发 700ms 慢请求：请求窗口 [H+1800, H+2500]。
  //      无「请求开始 touch」→ 最后一个 touch 是 H，H+2400-Δ 落在窗口内 → 会话被清；
  //      有 → 存活时间从 H+1800 重算，H+2400-Δ 只过了 600-Δ < TTL → 不会被判空闲。
  // 用这组数而不是「请求 > TTL」：两次 touch 的语义本来就只能保证「从请求开始算有一整个 TTL」，
  // 比 TTL 还长的单个请求不在本护栏承诺范围内。
  const ttl = 1200;
  const b = bootBridge({ env: { TBMAIL_SESSION_TTL_MS: String(ttl) } });
  t.after(() => stopBridge(b));
  const port = await b.port;

  const dec = new FrameDecoder();
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      if (f.t === "req" && f.op === "settings.get") {
        b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data: SETTINGS_DATA }));
        continue;
      }
      if (f.t !== "req" || f.op !== "messages.query") continue;
      const id = f.id;
      // 慢扩展：故意拖过 TTL 边界才回包，模拟真实的长 tools/call。
      setTimeout(() => {
        b.child.stdin.write(encodeFrame({ t: "res", id, ok: true, data: { listId: null, messages: [] } }));
      }, 700);
    }
  });

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const sid = await handshake(port);

  // 先空闲掉大部分 TTL，让请求正好压在 TTL 边界上（真实场景：久闲后的第一次调用）。
  await new Promise((r) => setTimeout(r, 1800));

  const call = mcpPost(
    port,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_messages", arguments: {} } },
    { sessionId: sid },
  ).then(async (res) => ({ status: res.status, text: await res.text() }));

  let result: { status: number; text: string };
  try {
    // 客户端超时要远大于慢请求（700ms），这样断言失败只会是「会话被清/连接断」而不是「请求太慢」。
    result = await Promise.race([
      call,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("请求 5s 内未返回（会话被误清？）")), 5000)),
    ]);
  } catch (e) {
    assert.fail(`在飞请求在 TTL 边界被误杀：${String(e)}`);
  }

  assert.equal(result.status, 200, `在飞请求不该因 TTL 被误杀，实际 ${result.status}: ${result.text.slice(0, 200)}`);
  // 被误杀时的典型形状不是 500，而是「状态 200 + 空响应体」：工具已经执行完了，
  // transport 却在写回包前被 close 掉——正是要防的那个故障。
  assert.ok(
    result.text.trim().length > 0,
    "在飞请求在 TTL 边界被误杀：返回了空响应体（工具已执行但客户端拿不到结果）",
  );
  const rpc = parseRpc(result.text);
  assert.notEqual(rpc.result?.isError, true, `工具调用不应报错: ${result.text.slice(0, 300)}`);
  assert.deepEqual(toolPayload(rpc).messages, [], "慢请求的工具结果必须完整返回");

  const log = fs.readFileSync(b.logFile, "utf8");
  assert.doesNotMatch(log, new RegExp(`evict session=${sid}`), "在飞请求期间会话不得被当成空闲淘汰");

  // 完成后会话仍在（完成时的 touch 也应生效）
  const after = await mcpPost(port, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, { sessionId: sid });
  assert.equal(after.status, 200, "请求完成后会话应仍然存在");
  await after.text();
});

test("会话上限：超限淘汰最久未活动者，服务仍能接受新 initialize", async (t) => {
  const b = bootBridge({ env: { TBMAIL_MAX_SESSIONS: "2" } });
  t.after(() => stopBridge(b));
  const port = await b.port;

  const sid1 = await handshake(port);
  const sid2 = await handshake(port);
  const sid3 = await handshake(port);
  assert.equal(new Set([sid1, sid2, sid3]).size, 3, "三个会话应互不相同");

  // sid1 最久未活动 → 建 sid3 时被淘汰
  const evicted = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid1 });
  assert.equal(evicted.status, 404, "最早的 sid 必须被容量淘汰（404）");
  await evicted.text();

  const kept = await mcpPost(port, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, { sessionId: sid2 });
  assert.equal(kept.status, 200, "较新的 sid 应仍然可用");
  await kept.text();

  const log = await waitForLog(b.logFile, /evict session=.+ reason=capacity/);
  assert.match(log, /reason=capacity/, "容量淘汰必须写日志");
  assert.doesNotMatch(log, new RegExp(TOKEN), "日志不得包含 token");

  // 仍然能接受新的 initialize（不是把服务打死）
  const sid4 = await handshake(port);
  assert.ok(sid4, "超限后仍应能建立新会话");
});

test("请求体超限：声明超长 Content-Length 立即 413，且连接被关闭（不半开）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const head = [
    "POST /mcp HTTP/1.1",
    `host: 127.0.0.1:${port}`,
    `authorization: ${AUTH}`,
    "content-type: application/json",
    "accept: application/json, text/event-stream",
    "content-length: 999999999",
    "\r\n",
  ].join("\r\n");

  const response = await rawRequest(port, head, '{"jsonrpc":"2.0"');
  assert.match(response, /^HTTP\/1\.1 413/, `应是 413，实际:\n${response.slice(0, 300)}`);
  assert.match(response, /payload too large/);
  assert.match(response, /connection: close/i, "413 必须告知客户端连接将关闭");

  // 连接关闭后服务仍健康
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
});

test("单元素批处理 [initialize] 也按 initialize 处理（不再误报需要 session id）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const res = await mcpPost(port, [INIT]);
  assert.equal(res.status, 200, "[initialize] 应被当作 initialize");
  const sid = res.headers.get("mcp-session-id");
  assert.ok(sid, "批处理 initialize 也应返回 mcp-session-id");
  await res.text();
});

test("清扫定时器已 unref：只有它时不会阻止宿主进程退出", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-unref-"));
  const logger = new FileLogger(path.join(dir, "b.log"));
  const rpc = new RpcClient(() => {});

  // 直接观测 startHttp 内部那个 interval：unref 生效则 hasRef() === false，
  // 即事件循环不会为它多活一拍（等价于「只有该 timer 时进程能退出」）。
  const captured: NodeJS.Timeout[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args);
    captured.push(timer);
    return timer;
  }) as typeof setInterval;

  try {
    const handle = await startHttp({
      createServer: () => createBridgeServer({ rpc }),
      rpc,
      token: TOKEN,
      port: 0,
      logger,
      sessionTtlMs: 60_000,
    });
    try {
      assert.ok(captured.length >= 1, "startHttp 应建立空闲清扫定时器");
      for (const timer of captured) {
        assert.equal(timer.hasRef(), false, "清扫定时器必须 unref()，否则会拖住宿主进程退出");
      }
    } finally {
      await handle.close();
    }
  } finally {
    globalThis.setInterval = realSetInterval;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("收尾：没有残留子进程", () => {
  assert.equal(liveChildren.size, 0, `仍有残留子进程: ${liveChildren.size}`);
});

test("hello 拉取工具开关并处理 settings.changed 通知（非法通知被忽略）", async (t) => {
  const b = bootBridge();
  t.after(() => stopBridge(b));
  const port = await b.port;

  const dec = new FrameDecoder();
  b.child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      if (f.t !== "req") continue;
      const data = f.op === "settings.get" ? SETTINGS_DATA : { listId: null, messages: [] };
      b.child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data }));
    }
  });

  b.child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "e2e" }));
  const sid = await handshake(port);

  const toolNames = async () => {
    const res = await mcpPost(port, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { sessionId: sid });
    const rpc = parseRpc(await res.text());
    return (rpc.result?.tools ?? []).map((x: any) => x.name as string);
  };
  const waitFor = async (pred: (names: string[]) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const names = await toolNames();
      if (pred(names)) return names;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("tools/list 未在预期时间内收敛");
  };

  // 启动快照 = 默认 10 开 1 关：没有 send_message
  const initial = await waitFor((n) => n.length === 10);
  assert.equal(initial.includes("send_message"), false);
  assert.equal(initial.includes("search_messages"), true);

  // 扩展推全开 → 列表变 11
  const allOn = Object.fromEntries(TOOL_NAMES.map((n) => [n, true]));
  b.child.stdin.write(encodeFrame({ t: "notify", event: "settings.changed", data: { tools: allOn } }));
  const opened = await waitFor((n) => n.length === 11);
  assert.equal(opened.includes("send_message"), true);

  // 非法通知：缺键 → 被忽略，列表保持 11
  b.child.stdin.write(encodeFrame({ t: "notify", event: "settings.changed", data: { tools: { search_messages: false } } }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await toolNames()).length, 11);

  // 禁用 search_messages → 列表 10 且直接调用返回 TOOL_DISABLED
  b.child.stdin.write(
    encodeFrame({ t: "notify", event: "settings.changed", data: { tools: { ...allOn, search_messages: false } } }),
  );
  await waitFor((n) => n.length === 10 && !n.includes("search_messages"));

  const call = await mcpPost(
    port,
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_messages", arguments: {} } },
    { sessionId: sid },
  );
  const callRpc = parseRpc(await call.text());
  assert.equal(callRpc.result?.isError, true);
  assert.equal(toolPayload(callRpc).code, "TOOL_DISABLED");
});
