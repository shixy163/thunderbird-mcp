# Thunderbird 邮件 MCP 服务 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Thunderbird 启动后自动对外提供一个本地 MCP 服务（streamable HTTP + Bearer），提供 5 个只读工具与 5 个可回收写工具，**不含发信**。

**Architecture:** MailExtension（MV2 persistent background）通过 `runtime.connectNative` 拉起宿主进程；宿主同时充当 native 帧的 RPC 服务端与 MCP HTTP 服务端，工具调用 → native 帧 → `messenger.*` → 真实邮箱。宿主生命周期由 TB 的管道决定。

**Tech Stack:** Node 24（原生 TS type-stripping，无 ts-node/tsx）、TypeScript、`@modelcontextprotocol/sdk@1.32.2`、zod v4、`node:test`、esbuild、Node SEA（备用打包路径）、Thunderbird MailExtension API（TB 159 已核对 schema）。

**Spec:** `docs/superpowers/specs/2026-11-12-thunderbird-mcp-design.md`

## Global Constraints

- 平台：Windows + git-bash；Node ≥ 24（实测 v24.11.1）；Thunderbird 159.0。
- 端口固定 `127.0.0.1:8765`；只在 `127.0.0.1` 监听，禁止 `0.0.0.0`。
- 鉴权：`~/.tbmail-mcp/token` 文件内容为 `Bearer <base64url-32B>`；缺失或不匹配返回 401。
- 日志：`~/.tbmail-mcp/bridge.log`，5MB 轮转；**不得记录邮件正文、token**。
- 单帧上限 900KB；附件分块 256KB；普通 op 超时 10s，`get_message` 30s，附件块 20s。
- 工具入参 `ids[]` 上限 100，`limit` 上限 100，`limit` 默认 20。
- **禁止**申请 `messages.send` / `compose.send` 权限；**禁止**出现 `send_message` 工具；删除一律不传 `deletePermanently`。
- 工具返回永远为 `{ok:true, ...}` 或 `{ok:false, code, message, retryable?}`；错误码集合固定为：`THUNDERBIRD_NOT_CONNECTED`、`THUNDERBIRD_TIMEOUT`、`FOLDER_NOT_FOUND`、`MESSAGE_NOT_FOUND`、`UNKNOWN_TAG`、`PERMISSION_DENIED`、`ATTACHMENT_TOO_LARGE`、`BAD_REQUEST`、`INTERNAL`。
- TS 只用**可擦除语法**（无 `enum`、无 `namespace`、无参数属性），所有相对 import 写显式 `.ts` 后缀（Node 直接运行 + esbuild 双层兼容）。
- 扩展用 MV2，扩展 id 固定 `tbmail-mcp@local`。
- 每个任务结束必须 `node --test` 全绿后才提交。

## 文件结构（已锁定）

```
package.json / tsconfig.json
src/protocol/frames.ts      帧编解码（4B LE 长度 + UTF-8 JSON）
src/protocol/rpc.ts         RpcClient：op 白名单、超时、错误映射、连接状态
src/protocol/errors.ts      BridgeError + 错误码常量
src/bridge/log.ts           文件日志 + 轮转
src/bridge/token.ts         token 读取/生成/校验
src/bridge/http.ts          HTTP server + StreamableHTTPServerTransport + 401 门禁
src/bridge/server.ts        McpServer 组装 + 工具注册入口
src/bridge/main.ts          入口：native 通道 + RPC + HTTP
src/tools/index.ts          registerAllTools(server, rpc)
src/tools/read.ts           5 个读工具中的 4 个（不含附件）
src/tools/attachment.ts     get_attachment（分块接收 + 落盘 + sha256）
src/tools/write.ts          5 个写工具
src/tools/schemas.ts        所有 zod schema（单一定义源）
src/util/paths.ts           save_dir 白名单校验（拒绝 ../ 穿越）
src/util/text.ts            HTML → 纯文本
extension/manifest.json
extension/background.js     连接/重连/心跳/dispatch
extension/rpc.js            op → adapter 路由
extension/adapters/messages.js
extension/adapters/folders.js
extension/adapters/contacts.js
scripts/install.mjs         写 native 清单 + 注册表 + token 目录
scripts/uninstall.mjs
scripts/pack.mjs            esbuild bundle（+ 可选 SEA exe）
scripts/check.mjs           体检：token/注册表/端口/扩展版本
tests/frames.test.ts
tests/rpc.test.ts
tests/token.test.ts
tests/paths.test.ts
tests/http.e2e.test.ts      真进程：模拟扩展在 stdin 上回包，curl HTTP 列工具
tests/tools.read.test.ts
tests/tools.write.test.ts
tests/negative.test.ts      缺 token/未知 op/../ 穿越/发信工具不存在
```

---

### Task 0: 风险闸门（spike）——✅ 已通过（2026-11-13 实测）

> **实测结论（`docs/spike-0-results.md` §0）**：S1=YES / S2=YES / S3=YES（TB 接受 `.cmd` 作 host path）/ S3_SEA=OK。
> **三条对后续任务的强制修正**（原计划文字与之冲突时以下面为准）：
> 1. **无需修改 `xpinstall.signatures.required`**：TB 159 的 `AppConstants.MOZ_REQUIRE_SIGNING=false`，该 pref 默认即 `false`，未签名扩展合法（`signedState=-1` 且 `appDisabled:false`）。
> 2. **`about:debugging` 临时加载不可用**（用户环境无该面板），改用**侧载**：把扩展目录放到 `<profile>/extensions/tbmail-mcp@local/`，TB 重启后注册。
> 3. **侧载会被自动禁用**（`foreignInstall:true` + `userDisabled:true`）：安装器必须写 `extensions.autoDisableScopes=0`，或安装后检测 `userDisabled` 并显式启用。这是产品级必须处理的坑，否则「装了但没生效」。
> 4. `.cmd` 垫片可用，SEA exe 作为备选保留；Task 9 优先发 `.cmd` + `ping-host.js` 等价的桥 bundle。

**Files:**
- Create: `docs/spike-0-results.md`
- Create: `spike/extension/manifest.json`, `spike/extension/background.js`
- Create: `spike/host/ping-host.js`, `spike/host/local.tbmail.mcp.json`, `spike/host/run-host.cmd`
- Create: `spike/install-spike.mjs`, `spike/uninstall-spike.mjs`

**Interfaces:**
- Consumes: 无
- Produces: 三个结论，写入 `docs/spike-0-results.md`（后续任务全部依赖）：
  - `S1: 未签名扩展能否重启后常驻` = YES/NO
  - `S2: native messaging 管道是否可用` = YES/NO
  - `S3: host path 是否接受 .cmd` = YES/NO（NO ⇒ Task 9 必须走 SEA exe）

- [ ] **Step 1: 写最小扩展（只做 ping/pong）**

`spike/extension/manifest.json`:

```json
{
  "manifest_version": 2,
  "name": "tbmail-mcp spike",
  "version": "0.0.1",
  "browser_specific_settings": { "gecko": { "id": "tbmail-mcp@local" } },
  "permissions": ["nativeMessaging"],
  "background": { "scripts": ["background.js"], "persistent": true }
}
```

`spike/extension/background.js`:

```js
const HOST = "local.tbmail.mcp";

function log(...a) {
  messenger.runtime.getPlatformInfo; // 探针：确认 messenger 全局存在
  console.log("[spike]", ...a);
}

function connect() {
  let port;
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    log("connectNative threw", String(e));
    setTimeout(connect, 3000);
    return;
  }
  port.onMessage.addListener((m) => {
    log("recv", JSON.stringify(m));
    if (m && m.t === "ping") port.postMessage({ t: "pong", echo: m.echo, version: browser.runtime.getManifest().version });
  });
  port.onDisconnect.addListener(() => {
    log("disconnected", String(port.error));
    setTimeout(connect, 3000);
  });
  port.postMessage({ t: "hello", version: browser.runtime.getManifest().version });
}

connect();
```

- [ ] **Step 2: 写最小宿主（stdin 读帧，收到 ping 回 pong，5 秒内没握手则退出）**

`spike/host/ping-host.js`:

```js
const fs = require("node:fs");
const LOG = require("node:path").join(process.env.APPDATA, "tbmail-mcp", "spike-host.log");
fs.mkdirSync(require("node:path").dirname(LOG), { recursive: true });
const log = (...a) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(" ")}\n`);

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
    buf = buf.subarray(4 + len);
    log("recv", JSON.stringify(msg));
    if (msg.t === "hello") {
      const out = Buffer.from(JSON.stringify({ t: "ping", echo: "hello-ok" }), "utf8");
      const head = Buffer.alloc(4);
      head.writeUInt32LE(out.length, 0);
      process.stdout.write(Buffer.concat([head, out]));
    }
  }
});
process.stdin.on("end", () => { log("stdin end"); process.exit(0); });
log("host started pid=" + process.pid + " argv=" + process.argv.join(" "));
setTimeout(() => { log("no handshake in 5s, exit"); process.exit(3); }, 5000).unref();
```

`spike/host/local.tbmail.mcp.json`（安装脚本会填绝对路径）:

```json
{
  "name": "local.tbmail.mcp",
  "description": "tbmail-mcp spike host",
  "path": "__HOST_PATH__",
  "type": "stdio",
  "allowed_extensions": ["tbmail-mcp@local"]
}
```

`spike/host/run-host.cmd`:

```bat
@echo off
"C:\Program Files\nodejs\node.exe" "%APPDATA%\tbmail-mcp\ping-host.js"
```

- [ ] **Step 3: 写 spike 安装脚本（写注册表 + 复制 host 文件）**

`spike/install-spike.mjs`:

```js
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dst = path.join(os.homedir(), "AppData", "Roaming", "tbmail-mcp");
fs.mkdirSync(dst, { recursive: true });
fs.copyFileSync(path.join(here, "host", "ping-host.js"), path.join(dst, "ping-host.js"));
fs.copyFileSync(path.join(here, "host", "run-host.cmd"), path.join(dst, "run-host.cmd"));

const hostPath = path.join(dst, "run-host.cmd");
const manifest = fs
  .readFileSync(path.join(here, "host", "local.tbmail.mcp.json"), "utf8")
  .replace("__HOST_PATH__", hostPath.replace(/\\/g, "\\\\"));
fs.writeFileSync(path.join(dst, "local.tbmail.mcp.json"), manifest);

const key = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp";
execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", path.join(dst, "local.tbmail.mcp.json"), "/f"], { stdio: "inherit" });
console.log("installed:", key);
```

- [ ] **Step 4: 装载扩展并观察**

手动操作（记录到 spike 结果文档）：
1. TB → `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → 选 `spike/extension/manifest.json`
2. 观察 `%APPDATA%\tbmail-mcp\spike-host.log` 是否出现 `recv {"t":"hello"...}` 与 `[spike] recv {"t":"pong"...}`（扩展 console 见 `about:debugging` 的 Inspect）

Expected（S2/S3 判据）: 日志出现 `{"t":"hello"}`，且扩展侧收到 `ping` —— 说明 native messaging 通、`.cmd` 可当 host path。

- [x] **Step 5: 验证未签名扩展能否常驻（S1）——已完成，见 `docs/spike-0-results.md` §7**
  实测方式：侧载（`node spike/install-side-load.mjs`）→ 重启 TB → 在附加组件页点一次「启用」→ 查 `extensions.json` 的 `active/userDisabled/appDisabled` 与 `spike-host.log`。
  结果：`signedState=-1, appDisabled=false`（签名不拦）、`foreignInstall:true, userDisabled:true`（侧载需手动启用一次）、启用后 `active:true` 且 TB 自动拉起宿主。**原「改 `xpinstall.signatures.required`」步骤作废，不要执行。**
  以下为原始步骤记录，仅作历史参考：

1. TB → 设置 → 高级 → 配置编辑器 → `xpinstall.signatures.required` 设为 `false`
2. 把 `spike/extension` 打包为 xpi（zip 内容在根）：

```bash
cd spike/extension && zip -r ../tbmail-spike.xpi . -x '.*'
```

3. TB → 附加组件 → 齿轮 → 从文件安装附加组件 → 选 `spike/tbmail-spike.xpi`
4. **完全退出 TB 并重启**，检查 `about:debugging#/runtime/this-firefox` 或 `addons.json` 中扩展是否仍启用

Expected: 扩展仍启用且自动连接（日志出现新的 `host started`）。若被禁用/拒绝安装，记录 `S1=NO` 并执行 §9 R1 退路（AMO 未 listed 签名 / 自签），**暂停后续任务**。

- [ ] **Step 6: 若 S3=NO，做 SEA 打包可行性验证**

```bash
mkdir -p spike/sea && cd spike/sea
cat > entry.cjs <<'JS'
const fs = require("node:fs");
fs.appendFileSync(require("node:path").join(process.env.APPDATA, "tbmail-mcp", "sea.log"), "sea ok pid=" + process.pid + "\n");
JS
cat > sea-config.json <<'JSON'
{ "main": "entry.cjs", "output": "entry.blob", "disableExperimentalSEAWarning": true }
JSON
node --experimental-sea-config sea-config.json
cp "$(node -p 'process.execPath')" tbmail-mcp.exe
npx --yes postject tbmail-mcp.exe NODE_SEA_BLOB entry.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
```

把 manifest 的 `path` 改成该 exe 路径，重装 spike，验证日志出现 `sea ok`。

Expected: SEA exe 可作为 host 被拉起。若失败，记录并在 Task 9 改用「node.exe 副本 + `NODE_OPTIONS=--require`」方案前先询问用户。

- [ ] **Step 7: 写结论并提交**

`docs/spike-0-results.md` 必须包含：S1/S2/S3 三个判定、实际命令、日志片段、`xpinstall.signatures.required` 的实际效果、落选的替代路径。

```bash
git add docs/spike-0-results.md spike
git commit -m "chore(spike): 验证签名常驻/native messaging/host 可执行形态"
```

- [ ] **Step 8: 清理 spike 环境（保留文件，移除注册表与扩展）**

```bash
node spike/uninstall-spike.mjs
```

（`uninstall-spike.mjs` = `reg delete "HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp" /f`；扩展在 TB 附加组件页移除）

---

### Task 1: 工程骨架 + 帧编解码

**Files:**
- Create: `package.json`, `tsconfig.json`
- Create: `src/protocol/frames.ts`
- Test: `tests/frames.test.ts`

**Interfaces:**
- Produces:
  - `type Frame = {t:"req";id:string;op:string;args:unknown} | {t:"res";id:string;ok:true;data:unknown} | {t:"res";id:string;ok:false;code:string;message:string} | {t:"ping"} | {t:"pong"} | {t:"hello";version:number;extensionVersion:string}`
  - `encodeFrame(f: Frame): Buffer`
  - `class FrameDecoder { push(chunk: Buffer): Frame[] }`
  - `MAX_FRAME_BYTES = 900_000`

- [ ] **Step 1: 初始化依赖**

```bash
cd D:/Code/thunderbird_skill
npm i @modelcontextprotocol/sdk@1.32.2 zod@4
npm i -D typescript esbuild
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

`package.json` 的 `scripts`:

```json
{
  "scripts": {
    "test": "node --test \"tests/**/*.test.ts\"",
    "typecheck": "tsc -p tsconfig.json",
    "start": "node --experimental-strip-types src/bridge/main.ts",
    "pack": "node scripts/pack.mjs"
  }
}
```

- [ ] **Step 2: 写失败测试**

`tests/frames.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { encodeFrame, FrameDecoder } from "../src/protocol/frames.ts";

test("encodeFrame 前缀为 4 字节小端长度", () => {
  const b = encodeFrame({ t: "ping" });
  assert.equal(b.readUInt32LE(0), b.length - 4);
  assert.deepEqual(JSON.parse(b.subarray(4).toString("utf8")), { t: "ping" });
});

test("decoder 能跨 chunk 拼接", () => {
  const d = new FrameDecoder();
  const whole = encodeFrame({ t: "ping" });
  assert.deepEqual(d.push(whole.subarray(0, 2)), []);
  assert.deepEqual(d.push(whole.subarray(2)), [{ t: "ping" }]);
});

test("decoder 一次解析多帧", () => {
  const d = new FrameDecoder();
  const buf = Buffer.concat([encodeFrame({ t: "ping" }), encodeFrame({ t: "pong" })]);
  assert.deepEqual(d.push(buf), [{ t: "ping" }, { t: "pong" }]);
});

test("decoder 对超长帧抛错", () => {
  const d = new FrameDecoder();
  const head = Buffer.alloc(4);
  head.writeUInt32LE(1_000_000, 0);
  assert.throws(() => d.push(head), /frame too large/);
});

test("decoder 对非法 JSON 抛错并带 code", () => {
  const d = new FrameDecoder();
  const payload = Buffer.from("not json", "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  assert.throws(() => d.push(Buffer.concat([head, payload])), /bad frame/);
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test tests/frames.test.ts`
Expected: FAIL，`Cannot find module '../src/protocol/frames.ts'`

- [ ] **Step 4: 实现 frames.ts**

```ts
export const MAX_FRAME_BYTES = 900_000;

export type Frame =
  | { t: "req"; id: string; op: string; args: unknown }
  | { t: "res"; id: string; ok: true; data: unknown }
  | { t: "res"; id: string; ok: false; code: string; message: string }
  | { t: "ping" }
  | { t: "pong" }
  | { t: "hello"; version: number; extensionVersion: string };

export function encodeFrame(f: Frame): Buffer {
  const payload = Buffer.from(JSON.stringify(f), "utf8");
  if (payload.length > MAX_FRAME_BYTES) throw new Error(`frame too large: ${payload.length}`);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

export class FrameDecoder {
  #buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    const out: Frame[] = [];
    while (this.#buf.length >= 4) {
      const len = this.#buf.readUInt32LE(0);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame too large: ${len}`);
      if (this.#buf.length < 4 + len) break;
      const raw = this.#buf.subarray(4, 4 + len).toString("utf8");
      this.#buf = this.#buf.subarray(4 + len);
      try {
        out.push(JSON.parse(raw) as Frame);
      } catch {
        throw new Error(`bad frame: ${raw.slice(0, 80)}`);
      }
    }
    return out;
  }
}
```

- [ ] **Step 5: 运行测试确认通过，并 typecheck**

Run: `node --test tests/frames.test.ts && npx tsc -p tsconfig.json`
Expected: 5 tests PASS，tsc 无输出

- [ ] **Step 6: 提交**

```bash
git add package.json package-lock.json tsconfig.json src/protocol/frames.ts tests/frames.test.ts
git commit -m "feat(protocol): 帧编解码与解码器"
```

---

### Task 2: RPC 客户端（白名单、超时、错误映射、连接状态）

**Files:**
- Create: `src/protocol/errors.ts`, `src/protocol/rpc.ts`
- Test: `tests/rpc.test.ts`

**Interfaces:**
- Consumes: `Frame`, `encodeFrame`, `FrameDecoder`（Task 1）
- Produces:
  - `type ErrorCode = "THUNDERBIRD_NOT_CONNECTED" | ... `（Global Constraints 列出的 9 个）
  - `class BridgeError extends Error { code: ErrorCode; retryable: boolean }`
  - `const ALLOWED_OPS: ReadonlySet<string>`
  - `class RpcClient { constructor(sink: (f: Frame) => void, opts?: { defaultTimeoutMs?: number }) ; feed(f: Frame): void ; request<T>(op: string, args: unknown, timeoutMs?: number): Promise<T> ; setConnected(v: boolean): void ; get connected(): boolean ; closeAll(): void }`

- [ ] **Step 1: 写失败测试**

`tests/rpc.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { RpcClient } from "../src/protocol/rpc.ts";
import { BridgeError } from "../src/protocol/errors.ts";

function harness() {
  const sent: any[] = [];
  const rpc = new RpcClient((f) => sent.push(f), { defaultTimeoutMs: 50 });
  rpc.setConnected(true);
  return { rpc, sent };
}

test("request 发出 req 帧，回包解析为 data", async () => {
  const { rpc, sent } = harness();
  const p = rpc.request("messages.query", { subject: "x" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].t, "req");
  assert.equal(sent[0].op, "messages.query");
  rpc.feed({ t: "res", id: sent[0].id, ok: true, data: { n: 1 } });
  assert.deepEqual(await p, { n: 1 });
});

test("未连接时立即抛 THUNDERBIRD_NOT_CONNECTED", async () => {
  const { rpc } = harness();
  rpc.setConnected(false);
  await assert.rejects(() => rpc.request("messages.query", {}), (e: any) => e.code === "THUNDERBIRD_NOT_CONNECTED");
});

test("白名单外的 op 抛 BAD_REQUEST 且不发送", async () => {
  const { rpc, sent } = harness();
  await assert.rejects(() => rpc.request("messages.sendMessage", {}), (e: any) => e.code === "BAD_REQUEST");
  assert.equal(sent.length, 0);
});

test("超时抛 THUNDERBIRD_TIMEOUT 并清空挂起表", async () => {
  const { rpc } = harness();
  await assert.rejects(() => rpc.request("messages.query", {}, 10), (e: any) => e.code === "THUNDERBIRD_TIMEOUT" && e.retryable === true);
});

test("扩展返回的失败码透传", async () => {
  const { rpc, sent } = harness();
  const p = rpc.request("messages.get", { id: "1" });
  rpc.feed({ t: "res", id: sent[0].id, ok: false, code: "MESSAGE_NOT_FOUND", message: "nope" });
  await assert.rejects(() => p, (e: any) => e instanceof BridgeError && e.code === "MESSAGE_NOT_FOUND");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/rpc.test.ts`
Expected: FAIL，模块不存在

- [ ] **Step 3: 实现 errors.ts 与 rpc.ts**

`src/protocol/errors.ts`:

```ts
export const ERROR_CODES = [
  "THUNDERBIRD_NOT_CONNECTED",
  "THUNDERBIRD_TIMEOUT",
  "FOLDER_NOT_FOUND",
  "MESSAGE_NOT_FOUND",
  "UNKNOWN_TAG",
  "PERMISSION_DENIED",
  "ATTACHMENT_TOO_LARGE",
  "BAD_REQUEST",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const RETRYABLE = new Set<ErrorCode>(["THUNDERBIRD_NOT_CONNECTED", "THUNDERBIRD_TIMEOUT", "INTERNAL"]);

export class BridgeError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = RETRYABLE.has(code)) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function isErrorCode(v: string): v is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(v);
}
```

`src/protocol/rpc.ts`:

```ts
import type { Frame } from "./frames.ts";
import { BridgeError, isErrorCode } from "./errors.ts";

export const ALLOWED_OPS: ReadonlySet<string> = new Set([
  "messages.query",
  "messages.continueList",
  "messages.getFull",
  "messages.listAttachments",
  "messages.getAttachmentFile",
  "messages.update",
  "messages.move",
  "messages.delete",
  "messages.saveMessage",
  "messages.tags.list",
  "accounts.list",
  "folders.resolve",
  "contacts.quickSearch",
  "contacts.get",
]);

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

let seq = 0;

export class RpcClient {
  #pending = new Map<string, Pending>();
  #connected = false;
  #sink: (f: Frame) => void;
  #defaultTimeoutMs: number;

  constructor(sink: (f: Frame) => void, opts: { defaultTimeoutMs?: number } = {}) {
    this.#sink = sink;
    this.#defaultTimeoutMs = opts.defaultTimeoutMs ?? 10_000;
  }

  get connected(): boolean {
    return this.#connected;
  }

  setConnected(v: boolean): void {
    this.#connected = v;
    if (!v) this.closeAll(new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接"));
  }

  request<T = unknown>(op: string, args: unknown, timeoutMs = this.#defaultTimeoutMs): Promise<T> {
    if (!ALLOWED_OPS.has(op)) {
      return Promise.reject(new BridgeError("BAD_REQUEST", `op 不在白名单: ${op}`));
    }
    if (!this.#connected) {
      return Promise.reject(new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未运行或扩展未加载"));
    }
    const id = `u-${++seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BridgeError("THUNDERBIRD_TIMEOUT", `op 超时(${timeoutMs}ms): ${op}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.#sink({ t: "req", id, op, args });
    });
  }

  feed(f: Frame): void {
    if (f.t !== "res") return;
    const p = this.#pending.get(f.id);
    if (!p) return;
    this.#pending.delete(f.id);
    clearTimeout(p.timer);
    if (f.ok) p.resolve(f.data);
    else p.reject(new BridgeError(isErrorCode(f.code) ? f.code : "INTERNAL", f.message));
  }

  closeAll(err = new BridgeError("INTERNAL", "RPC 通道关闭")): void {
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.#pending.clear();
  }
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/rpc.test.ts && npx tsc -p tsconfig.json`
Expected: 5 PASS

- [ ] **Step 5: 提交**

```bash
git add src/protocol/errors.ts src/protocol/rpc.ts tests/rpc.test.ts
git commit -m "feat(protocol): RPC 客户端含 op 白名单与超时"
```

---

### Task 3: token + 日志 + 路径安全

**Files:**
- Create: `src/bridge/token.ts`, `src/bridge/log.ts`, `src/util/paths.ts`
- Test: `tests/token.test.ts`, `tests/paths.test.ts`

**Interfaces:**
- Produces:
  - `const STATE_DIR: string`（`~/.tbmail-mcp`）
  - `ensureToken(file?: string): string`（返回裸 token，不含 `Bearer `；不存在则生成 32B base64url 并写 `Bearer <t>`）
  - `readToken(file?: string): string`（读文件并剥离 `Bearer ` 前缀；文件缺失抛 `BridgeError("PERMISSION_DENIED", ...)`）
  - `class FileLogger { constructor(file: string, maxBytes?: number) ; info(msg: string): void ; error(msg: string): void }`
  - `resolveSaveDir(requested: string | undefined, allowedRoots?: string[]): string`

- [ ] **Step 1: 写失败测试**

`tests/token.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureToken, readToken } from "../src/bridge/token.ts";

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-")), "token");
}

test("ensureToken 生成 32 字节并写入 Bearer 前缀", () => {
  const f = tmpFile();
  const t = ensureToken(f);
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(fs.readFileSync(f, "utf8").trim(), `Bearer ${t}`);
});

test("ensureToken 幂等", () => {
  const f = tmpFile();
  assert.equal(ensureToken(f), ensureToken(f));
});

test("readToken 剥离 Bearer 前缀", () => {
  const f = tmpFile();
  const t = ensureToken(f);
  assert.equal(readToken(f), t);
});

test("readToken 文件缺失抛 PERMISSION_DENIED", () => {
  assert.throws(() => readToken(tmpFile() + "-missing"), (e: any) => e.code === "PERMISSION_DENIED");
});
```

`tests/paths.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { resolveSaveDir } from "../src/util/paths.ts";

const root = path.join(os.homedir(), "Downloads", "tbmail-mcp");

test("默认落盘目录", () => {
  assert.equal(resolveSaveDir(undefined), root);
});

test("允许 root 内子目录", () => {
  assert.equal(resolveSaveDir("invoices"), path.join(root, "invoices"));
});

test("拒绝 ../ 穿越", () => {
  assert.throws(() => resolveSaveDir("../../Windows"), (e: any) => e.code === "BAD_REQUEST");
});

test("拒绝绝对路径", () => {
  assert.throws(() => resolveSaveDir("C:\\Windows"), (e: any) => e.code === "BAD_REQUEST");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/token.test.ts tests/paths.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现三个模块**

`src/bridge/token.ts`:

```ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BridgeError } from "../protocol/errors.ts";

export const STATE_DIR = path.join(os.homedir(), ".tbmail-mcp");
export const DEFAULT_TOKEN_FILE = path.join(STATE_DIR, "token");

export function ensureToken(file: string = DEFAULT_TOKEN_FILE): string {
  if (fs.existsSync(file)) return stripBearer(fs.readFileSync(file, "utf8"));
  const token = crypto.randomBytes(32).toString("base64url");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `Bearer ${token}`, { mode: 0o600 });
  return token;
}

export function readToken(file: string = DEFAULT_TOKEN_FILE): string {
  try {
    return stripBearer(fs.readFileSync(file, "utf8"));
  } catch {
    throw new BridgeError("PERMISSION_DENIED", `token 文件不可读: ${file}`);
  }
}

function stripBearer(s: string): string {
  return s.trim().replace(/^Bearer\s+/i, "").trim();
}
```

`src/bridge/log.ts`:

```ts
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./token.ts";

export class FileLogger {
  #file: string;
  #max: number;

  constructor(file = path.join(STATE_DIR, "bridge.log"), maxBytes = 5 * 1024 * 1024) {
    this.#file = file;
    this.#max = maxBytes;
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  info(msg: string): void {
    this.#write("INFO", msg);
  }

  error(msg: string): void {
    this.#write("ERROR", msg);
  }

  #write(level: string, msg: string): void {
    try {
      if (fs.existsSync(this.#file) && fs.statSync(this.#file).size > this.#max) {
        fs.copyFileSync(this.#file, `${this.#file}.1`);
        fs.writeFileSync(this.#file, "");
      }
      fs.appendFileSync(this.#file, `${new Date().toISOString()} [${level}] ${msg}\n`);
    } catch {
      // 日志失败不得影响主流程
    }
  }
}
```

`src/util/paths.ts`:

```ts
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { BridgeError } from "../protocol/errors.ts";

export const DEFAULT_SAVE_ROOT = path.join(os.homedir(), "Downloads", "tbmail-mcp");

export function resolveSaveDir(requested?: string, root: string = DEFAULT_SAVE_ROOT): string {
  if (requested === undefined || requested === "") {
    fs.mkdirSync(root, { recursive: true });
    return root;
  }
  if (path.isAbsolute(requested)) {
    throw new BridgeError("BAD_REQUEST", `save_dir 必须为相对路径: ${requested}`);
  }
  const abs = path.resolve(root, requested);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BridgeError("BAD_REQUEST", `save_dir 越界: ${requested}`);
  }
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/token.test.ts tests/paths.test.ts && npx tsc -p tsconfig.json`
Expected: 8 PASS

- [ ] **Step 5: 提交**

```bash
git add src/bridge/token.ts src/bridge/log.ts src/util/paths.ts tests/token.test.ts tests/paths.test.ts
git commit -m "feat(bridge): token、日志轮转、落盘路径安全"
```

---

### Task 4: MCP HTTP 服务 + 鉴权 + 真进程 e2e 骨架

**Files:**
- Create: `src/bridge/http.ts`, `src/bridge/server.ts`, `src/bridge/main.ts`
- Test: `tests/http.e2e.test.ts`

**Interfaces:**
- Consumes: `RpcClient`（Task 2）、`readToken`/`ensureToken`（Task 3）、`FileLogger`（Task 3）、`FrameDecoder`/`encodeFrame`（Task 1）
- Produces:
  - `createBridgeServer(deps: { rpc: RpcClient; logger: FileLogger }): McpServer`
  - `startHttp(deps: { mcp: McpServer; token: string; port: number; host?: string; logger: FileLogger }): Promise<{ port: number; close: () => Promise<void> }>`
  - 入口 CLI 标志：`--port <n>`、`--token-file <p>`、`--log-file <p>`、`--port-file <p>`（argv 风格，允许 `--port 0` 供测试）
  - 端点：`POST /mcp`（streamable HTTP）、`GET /healthz` → `{ok:true, connected:boolean}`

- [ ] **Step 1: 写失败 e2e 测试**

`tests/http.e2e.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeFrame, FrameDecoder } from "../src/protocol/frames.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function bootBridge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-e2e-"));
  const tokenFile = path.join(dir, "token");
  const portFile = path.join(dir, "port");
  fs.writeFileSync(tokenFile, "Bearer test-token-123");
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/bridge/main.ts", "--port", "0", "--port-file", portFile, "--token-file", tokenFile, "--log-file", path.join(dir, "b.log")], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { child, tokenFile, portFile, dir };
}

async function waitPort(portFile: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(portFile)) return Number(fs.readFileSync(portFile, "utf8").trim());
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("bridge 未在 5s 内启动");
}

test("无 token 返回 401，有 token 能 initialize 并 tools/list", async (t) => {
  const { child, tokenFile, portFile } = bootBridge();
  t.after(() => child.kill());
  const port = await waitPort(portFile);

  const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  assert.equal(unauth.status, 401);

  const token = fs.readFileSync(tokenFile, "utf8").trim();
  const init = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get("mcp-session-id");
  assert.ok(sessionId, "应返回 mcp-session-id");
});

test("模拟扩展回包后 tools/call 走通 RPC", async (t) => {
  const { child, tokenFile, portFile } = bootBridge();
  t.after(() => child.kill());
  const port = await waitPort(portFile);
  const token = fs.readFileSync(tokenFile, "utf8").trim();

  // 假扩展：读宿主发来的 req，回固定 res
  const dec = new FrameDecoder();
  let sawToolReq = false;
  child.stdout.on("data", (chunk: Buffer) => {
    for (const f of dec.push(chunk)) {
      if (f.t === "req") {
        sawToolReq = true;
        child.stdin.write(encodeFrame({ t: "res", id: f.id, ok: true, data: [] }));
      }
    }
  });
  child.stdin.write(encodeFrame({ t: "hello", version: 1, extensionVersion: "test" }));

  const post = (body: unknown, sessionId?: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: token,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.headers.get("mcp-session-id")!;
  await init.text();
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);

  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
  const listText = await list.text();
  assert.match(listText, /list_folders/);
  assert.doesNotMatch(listText, /send_message/);

  const call = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_folders", arguments: {} } }, sid);
  const callText = await call.text();
  assert.match(callText, /"ok":true/);
  assert.ok(sawToolReq, "扩展侧应收到 req 帧");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/http.e2e.test.ts`
Expected: FAIL（`src/bridge/main.ts` 不存在）

- [ ] **Step 3: 实现 http.ts**

```ts
import http from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomUUID } from "node:crypto";
import type { FileLogger } from "./log.ts";
import type { RpcClient } from "../protocol/rpc.ts";

export async function startHttp(deps: {
  mcp: McpServer;
  rpc: RpcClient;
  token: string;
  port: number;
  host?: string;
  logger: FileLogger;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const host = deps.host ?? "127.0.0.1";
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await deps.mcp.connect(transport);

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, connected: deps.rpc.connected }));
      return;
    }
    if (auth !== `Bearer ${deps.token}`) {
      deps.logger.error(`401 ${req.method} ${req.url}`);
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (!req.url?.startsWith("/mcp")) {
      res.writeHead(404).end();
      return;
    }
    void transport.handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : deps.port;
  deps.logger.info(`http listening on ${host}:${actualPort}`);

  return {
    port: actualPort,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await transport.close();
    },
  };
}
```

- [ ] **Step 4: 实现 server.ts（Task 4 只有 list_folders）**

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";

export function createBridgeServer(deps: { rpc: RpcClient }): McpServer {
  const mcp = new McpServer({ name: "thunderbird-mcp", version: "0.1.0" }, { instructions: "操作本机 Thunderbird 邮件。写操作仅建草稿/移动/标记/删除（进回收站），不支持发信。" });

  mcp.registerTool(
    "list_folders",
    {
      title: "列出邮箱账户与文件夹",
      description: "返回 Thunderbird 中所有账户及其文件夹树（含未读数与总数）。",
      inputSchema: { account: z.string().optional().describe("账户 id 或名称；省略则返回全部") },
    },
    async ({ account }) => {
      try {
        const data = await deps.rpc.request("accounts.list", { includeSubFolders: true, account });
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, accounts: data }) }] };
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError("INTERNAL", String(e));
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, code: err.code, message: err.message, retryable: err.retryable }) }], isError: true };
      }
    },
  );

  return mcp;
}
```

- [ ] **Step 5: 实现 main.ts（native 通道 + 连接状态 + 端口文件）**

```ts
import fs from "node:fs";
import { FrameDecoder, encodeFrame } from "../protocol/frames.ts";
import { RpcClient } from "../protocol/rpc.ts";
import { FileLogger } from "./log.ts";
import { readToken } from "./token.ts";
import { createBridgeServer } from "./server.ts";
import { startHttp } from "./http.ts";

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const logger = new FileLogger(arg("log-file"));
const rpc = new RpcClient((f) => {
  process.stdout.write(encodeFrame(f));
});

const dec = new FrameDecoder();
process.stdin.on("data", (chunk: Buffer) => {
  let frames;
  try {
    frames = dec.push(chunk);
  } catch (e) {
    logger.error(`bad frame: ${String(e)}`);
    return;
  }
  for (const f of frames) {
    if (f.t === "hello") {
      rpc.setConnected(true);
      logger.info(`extension connected v${f.extensionVersion}`);
    } else if (f.t === "ping") {
      process.stdout.write(encodeFrame({ t: "pong" }));
    } else if (f.t === "pong") {
      // 心跳正常
    } else {
      rpc.feed(f);
    }
  }
});

process.stdin.on("end", () => {
  logger.info("native channel closed, shutting down");
  rpc.setConnected(false);
  process.exit(0);
});

const token = readToken(arg("token-file"));
const mcp = createBridgeServer({ rpc });
const httpInfo = await startHttp({ mcp, rpc, token, port: Number(arg("port", "8765")), logger });

const portFile = arg("port-file");
if (portFile) fs.writeFileSync(portFile, String(httpInfo.port));

const heartbeat = setInterval(() => process.stdout.write(encodeFrame({ t: "ping" })), 15_000);
process.on("exit", () => clearInterval(heartbeat));
```

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test tests/http.e2e.test.ts`
Expected: 2 PASS（401 门禁、initialize + tools/list 不含 send_message、tools/call 触发 req 帧）

- [ ] **Step 7: 提交**

```bash
git add src/bridge/http.ts src/bridge/server.ts src/bridge/main.ts tests/http.e2e.test.ts
git commit -m "feat(bridge): MCP streamable HTTP 服务与 Bearer 门禁"
```

---

### Task 5: 扩展（连接、重连、dispatch）+ folders/contacts 适配

**Files:**
- Create: `extension/manifest.json`, `extension/background.js`, `extension/rpc.js`, `extension/adapters/folders.js`, `extension/adapters/contacts.js`
- Test: 手工真机（见 Step 6）

**Interfaces:**
- Consumes: 宿主侧 op 名（Task 2 白名单）
- Produces: 扩展可响应 `accounts.list`、`folders.resolve`、`contacts.quickSearch`、`contacts.get`
- 帧约定：扩展只处理 `{t:"req"}`，回 `{t:"res"}`；收到 `{t:"ping"}` 回 `{t:"pong"}`；连上即发 `{t:"hello",version:1}`

- [ ] **Step 1: manifest.json（固定 id + 最小权限）**

```json
{
  "manifest_version": 2,
  "name": "Thunderbird MCP Bridge",
  "version": "0.1.0",
  "description": "为本地 MCP 服务提供 Thunderbird 邮件读写能力（不含发信）",
  "browser_specific_settings": { "gecko": { "id": "tbmail-mcp@local" } },
  "permissions": [
    "nativeMessaging",
    "messagesRead",
    "messagesUpdate",
    "messagesMove",
    "messagesDelete",
    "messagesTags",
    "messages.save",
    "accountsRead",
    "addressBooks"
  ],
  "background": { "scripts": ["rpc.js", "adapters/folders.js", "adapters/contacts.js", "adapters/messages.js", "background.js"], "persistent": true }
}
```

> 加载顺序有硬性要求：`rpc.js` 必须先于三个 adapter（它创建 `TBM.handlers`，adapter 用 `Object.assign` 往里注册），`background.js` 最后。

- [ ] **Step 2: adapters/folders.js**

```js
/* global messenger, TBM */
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.folders = {
  async list({ account, includeSubFolders = true }) {
    const accounts = await messenger.accounts.list(includeSubFolders);
    const wanted = account ? accounts.filter((a) => a.id === account || a.name === account) : accounts;
    return wanted.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      folders: (a.folders || []).map(TBM.folders.toDto),
    }));
  },

  toDto(f) {
    return {
      id: f.id,
      name: f.name,
      path: f.path,
      type: f.type,
      specialUse: (f.specialUse || []).slice(),
      subFolders: (f.subFolders || []).map(TBM.folders.toDto),
    };
  },

  flatten(accounts) {
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes) {
        out.push(n);
        if (n.subFolders) walk(n.subFolders);
      }
    };
    for (const a of accounts) walk(a.folders || []);
    return out;
  },

  async resolve({ path }) {
    if (!path) throw Object.assign(new Error("缺少 path"), { code: "BAD_REQUEST" });
    const accounts = await TBM.folders.list({ includeSubFolders: true });
    const flat = TBM.folders.flatten(accounts);
    const byId = flat.find((f) => f.id === path);
    if (byId) return byId;
    const needles = path.split("/").map((s) => s.trim()).filter(Boolean);
    const hits = flat.filter((f) => {
      const own = String(f.path || f.name || "").toLowerCase();
      return needles.every((n) => own.includes(n.toLowerCase()));
    });
    if (hits.length === 1) return hits[0];
    if (hits.length === 0) throw Object.assign(new Error(`文件夹未找到: ${path}`), { code: "FOLDER_NOT_FOUND" });
    throw Object.assign(new Error(`文件夹匹配到多个: ${hits.map((h) => h.path).join(", ")}`), { code: "BAD_REQUEST" });
  },
};
```

- [ ] **Step 3: adapters/contacts.js**

```js
/* global messenger, TBM */
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.contacts = {
  async search({ query, limit = 10 }) {
    const books = await messenger.addressBooks.list(true);
    const out = [];
    for (const book of books) {
      if (book.type !== "addressBook") continue;
      try {
        const nodes = await messenger.contacts.quickSearch(book.id, { searchString: query, includeSubFolders: true });
        for (const c of nodes) {
          if (c.type !== "contact") continue;
          out.push({
            id: c.id,
            display_name: c.properties.DisplayName || c.properties.FirstName || "",
            emails: [c.properties.PrimaryEmail, c.properties.SecondEmail].filter(Boolean),
            organization: c.properties.Company || undefined,
            phone: c.properties.WorkPhone || c.properties.CellularNumber || undefined,
          });
          if (out.length >= limit) return out;
        }
      } catch (e) {
        // 单个通讯录失败不影响整体
      }
    }
    return out;
  },

  async get({ id }) {
    const c = await messenger.contacts.get(id);
    if (!c) throw Object.assign(new Error(`联系人未找到: ${id}`), { code: "MESSAGE_NOT_FOUND" });
    return {
      id: c.id,
      display_name: c.properties.DisplayName || "",
      emails: [c.properties.PrimaryEmail, c.properties.SecondEmail].filter(Boolean),
      organization: c.properties.Company || undefined,
    };
  },
};
```

- [ ] **Step 4: rpc.js（op 路由 + 错误归一化）**

```js
/* global messenger, TBM */
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.handlers = {
  "accounts.list": (args) => TBM.folders.list(args),
  "folders.resolve": (args) => TBM.folders.resolve(args),
  "contacts.quickSearch": (args) => TBM.contacts.search(args),
  "contacts.get": (args) => TBM.contacts.get(args),
};

TBM.dispatch = async function dispatch(req) {
  const handler = TBM.handlers[req.op];
  if (!handler) return { t: "res", id: req.id, ok: false, code: "BAD_REQUEST", message: `未知 op: ${req.op}` };
  try {
    const data = await handler(req.args || {});
    return { t: "res", id: req.id, ok: true, data };
  } catch (e) {
    return { t: "res", id: req.id, ok: false, code: e && e.code ? e.code : "INTERNAL", message: String((e && e.message) || e) };
  }
};
```

- [ ] **Step 5: background.js（连接/重连/心跳/日志）**

```js
/* global messenger, TBM */
const HOST = "local.tbmail.mcp";
let port = null;
let backoff = 1000;

function connect() {
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    schedule();
    return;
  }
  backoff = 1000;
  port.onMessage.addListener((msg) => {
    if (msg.t === "ping") {
      port.postMessage({ t: "pong" });
      return;
    }
    if (msg.t === "req") {
      TBM.dispatch(msg).then((res) => {
        try { port.postMessage(res); } catch (e) { console.error("[tbmail] post failed", e); }
      });
    }
  });
  port.onDisconnect.addListener(() => {
    console.error("[tbmail] native host disconnected:", port && port.error && String(port.error));
    port = null;
    schedule();
  });
  port.postMessage({ t: "hello", version: 1, extensionVersion: browser.runtime.getManifest().version });
}

function schedule() {
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 10000);
}

connect();
```

- [ ] **Step 6: 真机验证（读侧最小闭环）**

1. `node scripts/install.mjs` 之前先手工装载：TB → `about:debugging` → Load Temporary Add-on → `extension/manifest.json`
2. 在另一个终端起宿主（先无 MCP 客户端也可）：

```bash
node --experimental-strip-types src/bridge/main.ts --port 8765
curl -s -H "Authorization: $(cat ~/.tbmail-mcp/token)" http://127.0.0.1:8765/healthz
```

Expected: `{"ok":true,"connected":true}`

3. 用 MCP 检查器列工具并调 `list_folders`

```bash
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:8765/mcp --header "Authorization: $(cat ~/.tbmail-mcp/token)" --method tools/call --tool-name list_folders
```

Expected: 返回真实账户（`imap.exmail.qq.com`）与文件夹（收件箱/已发送/草稿…）

- [ ] **Step 7: 提交**

```bash
git add extension
git commit -m "feat(extension): native 连接与 folders/contacts 适配"
```

---

### Task 6: 读能力（search_messages / get_message / html→text / folders 工具）

**Files:**
- Create: `src/tools/schemas.ts`, `src/tools/read.ts`, `src/util/text.ts`, `src/tools/index.ts`
- Modify: `src/bridge/server.ts`（改为调用 `registerAllTools`）
- Create: `extension/adapters/messages.js`（query/getFull/tags）
- Test: `tests/tools.read.test.ts`

**Interfaces:**
- Consumes: `RpcClient.request`（Task 2）
- Produces:
  - `registerAllTools(mcp: McpServer, rpc: RpcClient, deps: { saveRoot?: string }): void`
  - 工具：`search_messages`、`get_message`、`list_folders`
  - `htmlToText(html: string): string`
  - 扩展 op：`messages.query`（args: `{queryInfo, limit}`）、`messages.continueList`、`messages.getFull`、`messages.tags.list`

- [ ] **Step 1: 写失败测试（红）**

`tests/tools.read.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { buildSearchArgs, shapeSearchResult, htmlToText, shapeFullMessage } from "../src/tools/read.ts";

test("search 默认 limit=20，超 100 被夹到 100", () => {
  assert.equal(buildSearchArgs({}).limit, 20);
  assert.equal(buildSearchArgs({ limit: 500 }).limit, 100);
});

test("search 把 unread/has_attachment 映射成 API 字段", () => {
  const a = buildSearchArgs({ unread: true, has_attachment: true, folder: "收件箱" });
  assert.equal(a.queryInfo.unread, true);
  assert.equal(a.queryInfo.attachment, true);
  assert.equal(a.folderPath, "收件箱");
});

test("shapeSearchResult 归一化字段", () => {
  const out = shapeSearchResult([{ id: "1", subject: "s", author: "a <a@b>", date: "2026-01-01T00:00:00Z", read: false, flagged: true, tags: ["t"], size: 10, folder: { path: "收件箱" } } as any]);
  assert.deepEqual(out.messages[0], {
    id: "1",
    subject: "s",
    author: "a <a@b>",
    date: "2026-01-01T00:00:00Z",
    read: false,
    flagged: true,
    tags: ["t"],
    size: 10,
    folder_path: "收件箱",
    has_attachments: undefined,
  });
});

test("htmlToText 去标签、解实体、压缩空行", () => {
  const t = htmlToText("<div>Hello <b>World</b></div><p>a&amp;b</p><p></p><p></p><p>x</p>");
  assert.equal(t, "Hello World\n\na&b\n\nx");
});

test("shapeFullMessage 优先 text/plain，截断超长正文", () => {
  const msg = { subject: "s", author: "a", recipients: ["b"], ccList: [], date: "d", body: "x".repeat(50), contentType: "text/plain" };
  const out = shapeFullMessage(msg as any, 10);
  assert.equal(out.body_text.length, 10);
  assert.equal(out.body_truncated, true);
});
```

`tests/tools.read.test.ts` 还需一个「工具层只做映射」的测试：用假 `rpc` 对象断言 `search_messages` 发出的 op 与 args：

```ts
test("search_messages 通过 messages.query 请求并夹紧分页", async () => {
  const calls: any[] = [];
  const fakeRpc = { request: async (op: string, args: any) => (calls.push([op, args]), []) } as any;
  const { invokeSearch } = await import("../src/tools/read.ts");
  const res = await invokeSearch(fakeRpc, { subject: "发票", limit: 5 });
  assert.equal(calls[0][0], "messages.query");
  assert.equal(calls[0][1].queryInfo.subject, "发票");
  assert.equal(res.ok, true);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/tools.read.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 util/text.ts**

```ts
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|tr|li|h[1-6]|blockquote)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  const decoded = withoutBlocks.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, g1: string) => {
    if (g1.startsWith("#x") || g1.startsWith("#X")) return String.fromCodePoint(parseInt(g1.slice(2), 16));
    if (g1.startsWith("#")) return String.fromCodePoint(parseInt(g1.slice(1), 10));
    return ENTITIES[g1] ?? m;
  });
  return decoded
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
```

- [ ] **Step 4: 实现 tools/read.ts（纯函数 + 两个工具绑定）**

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { htmlToText } from "../util/text.ts";

export function buildSearchArgs(input: {
  folder?: string;
  author?: string;
  subject?: string;
  body?: string;
  full_text?: string;
  from_date?: string;
  to_date?: string;
  unread?: boolean;
  has_attachment?: boolean;
  tags?: string[];
  limit?: number;
  offset?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const queryInfo: Record<string, unknown> = {};
  if (input.author) queryInfo.author = input.author;
  if (input.subject) queryInfo.subject = input.subject;
  if (input.body) queryInfo.body = input.body;
  if (input.full_text) queryInfo.fullText = input.full_text;
  if (input.from_date) queryInfo.fromDate = input.from_date;
  if (input.to_date) queryInfo.toDate = input.to_date;
  if (input.unread !== undefined) queryInfo.unread = input.unread;
  if (input.has_attachment !== undefined) queryInfo.attachment = input.has_attachment;
  if (input.tags?.length) queryInfo.tags = input.tags;
  queryInfo.messagesPerPage = limit;
  queryInfo.returnMessageListId = true;
  return { folderPath: input.folder, queryInfo, limit, offset: Math.max(input.offset ?? 0, 0) };
}

export function shapeSearchResult(messages: any[]) {
  return {
    messages: messages.map((m) => ({
      id: m.id,
      subject: m.subject,
      author: m.author,
      date: m.date,
      read: m.read,
      flagged: m.flagged,
      tags: m.tags ?? [],
      size: m.size,
      folder_path: m.folder?.path,
      has_attachments: m.hasAttachments,
    })),
  };
}

export function shapeFullMessage(msg: any, maxChars: number) {
  const raw = msg.body ?? "";
  const text = msg.contentType === "text/html" ? htmlToText(raw) : raw;
  const body_text = text.length > maxChars ? text.slice(0, maxChars) : text;
  return {
    id: msg.id,
    subject: msg.subject,
    author: msg.author,
    recipients: msg.recipients ?? [],
    cc: msg.ccList ?? [],
    date: msg.date,
    body_text,
    body_truncated: text.length > maxChars,
    attachments: (msg.attachments ?? []).map((a: any) => ({ name: a.name, size: a.size, content_type: a.contentType, part_name: a.partName })),
  };
}

export async function invokeSearch(rpc: Pick<RpcClient, "request">, input: Parameters<typeof buildSearchArgs>[0]) {
  const { folderPath, queryInfo, limit, offset } = buildSearchArgs(input);
  let folderId: string | undefined;
  if (folderPath) {
    const folder = (await rpc.request<any>("folders.resolve", { path: folderPath })) as { id: string };
    folderId = folder.id;
  }
  const page = (await rpc.request<any[]>("messages.query", { queryInfo: { ...queryInfo, ...(folderId ? { folderId } : {}) } })) ?? [];
  const acc = [...page];
  while (acc.length < offset + limit) {
    const more = (await rpc.request<any[]>("messages.continueList", {}).catch(() => [])) ?? [];
    if (!more.length) break;
    acc.push(...more);
  }
  const sliced = acc.slice(offset, offset + limit);
  return { ok: true as const, ...shapeSearchResult(sliced), total_estimate: acc.length };
}

export function registerReadTools(mcp: McpServer, rpc: RpcClient): void {
  const fail = (e: unknown) => {
    const err = e instanceof BridgeError ? e : new BridgeError("INTERNAL", String(e));
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code: err.code, message: err.message, retryable: err.retryable }) }], isError: true };
  };

  mcp.registerTool(
    "list_folders",
    {
      title: "列出邮箱账户与文件夹",
      description: "返回 Thunderbird 中所有账户及其文件夹树（含未读数与总数）。",
      inputSchema: { account: z.string().optional().describe("账户 id 或名称；省略则返回全部") },
    },
    async ({ account }) => {
      try {
        const accounts = await rpc.request("accounts.list", { includeSubFolders: true, account });
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, accounts }) }] };
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "search_messages",
    {
      title: "搜索邮件",
      description: "按发件人/主题/正文/时间/文件夹/未读/附件/标签检索邮件，返回摘要列表（不含正文）。",
      inputSchema: {
        folder: z.string().optional().describe("文件夹路径或 id，例如 收件箱"),
        author: z.string().optional(),
        subject: z.string().optional(),
        body: z.string().optional(),
        full_text: z.string().optional(),
        from_date: z.string().optional().describe("ISO 日期，含当天之后"),
        to_date: z.string().optional(),
        unread: z.boolean().optional(),
        has_attachment: z.boolean().optional(),
        tags: z.array(z.string()).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args) => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(await invokeSearch(rpc, args)) }] };
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "get_message",
    {
      title: "读取单封邮件",
      description: "取回单封邮件的完整正文（HTML 自动转纯文本）与附件清单。",
      inputSchema: {
        id: z.string(),
        max_body_chars: z.number().int().min(500).max(200_000).optional(),
      },
    },
    async ({ id, max_body_chars }) => {
      try {
        const msg = await rpc.request<any>("messages.getFull", { messageId: id }, 30_000);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...shapeFullMessage(msg, max_body_chars ?? 20_000) }) }] };
      } catch (e) {
        return fail(e);
      }
    },
  );
}
```

- [ ] **Step 5: extension/adapters/messages.js（query/continueList/getFull/tags.list）**

```js
/* global messenger, TBM */
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.listState = null;

TBM.messages = {
  async query({ queryInfo }) {
    const page = await messenger.messages.query(queryInfo);
    // messages.query 返回 MessageList（可 await 得数组，也可带 id 继续分页）
    return Array.isArray(page) ? page : Array.from(page.messages || []);
  },

  async continueList({}) {
    if (!TBM.listState) return [];
    const list = TBM.listState;
    TBM.listState = null;
    return Array.from(list.messages || []);
  },

  async getFull({ messageId }) {
    const full = await messenger.messages.getFull(messageId);
    return TBM.messages.toFullDto(full);
  },

  toFullDto(full) {
    const parts = [];
    const walk = (p) => {
      if (!p) return;
      if (Array.isArray(p.parts)) p.parts.forEach(walk);
      else parts.push(p);
    };
    walk(full);
    const pick = (ct) => parts.find((p) => (p.contentType || "").startsWith(ct) && typeof p.body === "string");
    const chosen = pick("text/plain") || pick("text/html") || {};
    const attachments = [];
    const walkAtt = (p) => {
      if (!p) return;
      if (p.parts) return p.parts.forEach(walkAtt);
      if (p.name && p.partName) attachments.push({ name: p.name, size: p.size, contentType: p.contentType, partName: p.partName });
    };
    walkAtt(full);
    return {
      id: full.id,
      subject: full.subject,
      author: full.author,
      recipients: full.recipients || [],
      ccList: full.ccList || [],
      date: full.date,
      contentType: (chosen.contentType || "text/plain").split(";")[0],
      body: chosen.body || "",
      attachments,
    };
  },

  async tagsList() {
    return messenger.messages.tags.list();
  },
};

Object.assign(TBM.handlers, {
  "messages.query": (args) => TBM.messages.query(args),
  "messages.continueList": (args) => TBM.messages.continueList(args),
  "messages.getFull": (args) => TBM.messages.getFull(args),
  "messages.tags.list": () => TBM.messages.tagsList(),
});
```

> 注意：`messages.query` 的分页语义以实际返回为准（MessageList 可 `await` 或取 `.messages`）。实现后必须在 Task 6 Step 7 的真机验证里确认「超过 100 封的文件夹」能通过 `continueList` 拿到第 2 页；若不支持就以 `messagesPerPage=limit` 单页为准，并把 `search_messages` 的 `total_estimate` 标记为近似值。

- [ ] **Step 6: 实现 tools/index.ts 并改 server.ts**

`src/tools/index.ts`:

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { registerReadTools } from "./read.ts";

export function registerAllTools(mcp: McpServer, rpc: RpcClient): void {
  registerReadTools(mcp, rpc);
}
```

`src/bridge/server.ts` 中把 `mcp.registerTool(...)` 整块替换为：

```ts
import { registerAllTools } from "../tools/index.ts";
// ...
  registerAllTools(mcp, deps.rpc);
  return mcp;
```

- [ ] **Step 7: 跑测试 + 真机验证**

Run: `node --test tests/tools.read.test.ts tests/http.e2e.test.ts && npx tsc -p tsconfig.json`
Expected: 全绿

真机：

```bash
# 宿主已在运行
TOKEN="$(cat ~/.tbmail-mcp/token)"
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:8765/mcp --header "Authorization: $TOKEN" --method tools/call --tool-name search_messages --tool-arg subject=测试
```

Expected: 命中真实邮件（没有则用 `unread=true` 搜未读）；`get_message` 取其中一封能返回正文文本。

- [ ] **Step 8: 提交**

```bash
git add src/tools src/util/text.ts src/bridge/server.ts extension/adapters/messages.js tests/tools.read.test.ts
git commit -m "feat(tools): search_messages/get_message 与消息适配层"
```

---

### Task 7: get_attachment（分块接收 + 落盘 + sha256）与 search_addressbook

**Files:**
- Create: `src/tools/attachment.ts`, `src/tools/contacts.ts`, `src/util/chunk.ts`
- Modify: `src/tools/index.ts`, `src/protocol/rpc.ts`（加 `attachment.chunk` 到白名单）, `extension/adapters/messages.js`
- Test: `tests/attachment.test.ts`

**Interfaces:**
- Produces:
  - `collectAttachment(rpc, { messageId, partName }): Promise<{ bytes: Buffer; sha256: string }>`（在 `src/util/chunk.ts`）
  - `registerAttachmentTool(mcp, rpc): void`、`registerContactsTool(mcp, rpc): void`
  - 扩展 op：`messages.getAttachmentFile`（args `{messageId, partName}` 返回 `{size, chunkSize, totalChunks}`）；`attachment.chunk`（args `{messageId, partName, index}` 返回 `{index, base64}`）
  - v1 单附件上限 `50 * 1024 * 1024`

- [ ] **Step 1: 写失败测试**

`tests/attachment.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectAttachment } from "../src/util/chunk.ts";

test("多块 base64 拼回原始字节并校验 sha256", async () => {
  const buf = crypto.randomBytes(300_000);
  const chunks = [buf.subarray(0, 100_000), buf.subarray(100_000, 200_000), buf.subarray(200_000)];
  let i = 0;
  const fakeRpc = {
    request: async (op: string) => {
      if (op === "messages.getAttachmentFile") return { size: buf.length, chunkSize: 100_000, totalChunks: chunks.length };
      return { index: i, base64: chunks[i++].toString("base64") };
    },
  } as any;
  const res = await collectAttachment(fakeRpc, { messageId: "m", partName: "1.2" });
  assert.equal(res.bytes.length, buf.length);
  assert.equal(res.sha256, crypto.createHash("sha256").update(buf).digest("hex"));
});

test("超过 50MB 抛 ATTACHMENT_TOO_LARGE", async () => {
  const fakeRpc = { request: async () => ({ size: 60 * 1024 * 1024, chunkSize: 100_000, totalChunks: 0 }) } as any;
  await assert.rejects(() => collectAttachment(fakeRpc, { messageId: "m", partName: "1.2" }), (e: any) => e.code === "ATTACHMENT_TOO_LARGE");
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/attachment.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 util/chunk.ts**

```ts
import crypto from "node:crypto";
import { BridgeError } from "../protocol/errors.ts";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export async function collectAttachment(
  rpc: { request: <T = unknown>(op: string, args: unknown, timeoutMs?: number) => Promise<T> },
  ids: { messageId: string; partName: string },
): Promise<{ bytes: Buffer; sha256: string }> {
  const meta = await rpc.request<{ size: number; chunkSize: number; totalChunks: number }>("messages.getAttachmentFile", ids, 20_000);
  if (meta.size > MAX_ATTACHMENT_BYTES) {
    throw new BridgeError("ATTACHMENT_TOO_LARGE", `附件 ${meta.size} 字节超过上限 ${MAX_ATTACHMENT_BYTES}`);
  }
  const parts: Buffer[] = [];
  for (let i = 0; i < meta.totalChunks; i++) {
    const chunk = await rpc.request<{ index: number; base64: string }>("attachment.chunk", { ...ids, index: i }, 20_000);
    parts.push(Buffer.from(chunk.base64, "base64"));
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== meta.size) {
    throw new BridgeError("INTERNAL", `附件长度不一致: 期望 ${meta.size} 实际 ${bytes.length}`);
  }
  return { bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}
```

> `attachment.chunk` 必须加入 `ALLOWED_OPS`（Task 2 的 `src/protocol/rpc.ts`），否则会被白名单拒绝——本任务同时修改该文件。

- [ ] **Step 4: 实现 tools/attachment.ts**

```ts
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { collectAttachment } from "../util/chunk.ts";
import { resolveSaveDir } from "../util/paths.ts";

function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "attachment.bin";
}

export function registerAttachmentTool(mcp: McpServer, rpc: RpcClient): void {
  mcp.registerTool(
    "get_attachment",
    {
      title: "保存附件到本地",
      description: "把指定邮件的附件内容保存到本地目录，返回落盘路径与 sha256。单附件上限 50MB。",
      inputSchema: {
        id: z.string().describe("邮件 id"),
        part_name: z.string().describe("附件 partName，来自 get_message 的 attachments"),
        save_dir: z.string().optional().describe("相对 ~/Downloads/tbmail-mcp 的子目录"),
        file_name: z.string().optional().describe("另存文件名；省略则用附件原名"),
      },
    },
    async ({ id, part_name, save_dir, file_name }) => {
      try {
        const dir = resolveSaveDir(save_dir);
        const { bytes, sha256 } = await collectAttachment(rpc, { messageId: id, partName: part_name });
        const target = path.join(dir, safeName(file_name ?? part_name.replace(/^.*\//, "")));
        fs.writeFileSync(target, bytes);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, saved_path: target, size: bytes.length, sha256 }) }] };
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError("INTERNAL", String(e));
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, code: err.code, message: err.message }) }], isError: true };
      }
    },
  );
}
```

> **注意**：`get_attachment` 需要真实附件文件名。`get_message` 已返回 `attachments[].name`，调用方应把该 `name` 作为 `file_name` 传入；`part_name` 只用于定位 MIME 分片。

- [ ] **Step 5: 扩展侧实现分块**

在 `extension/adapters/messages.js` 追加：

```js
TBM.attachmentCache = new Map();

Object.assign(TBM.handlers, {
  "messages.getAttachmentFile": async ({ messageId, partName }) => {
    const file = await messenger.messages.getAttachmentFile(messageId, partName);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunkSize = 256 * 1024;
    const totalChunks = Math.ceil(bytes.length / chunkSize);
    TBM.attachmentCache.set(`${messageId}|${partName}`, { bytes, chunkSize });
    return { size: bytes.length, chunkSize, totalChunks };
  },
  "attachment.chunk": async ({ messageId, partName, index }) => {
    const hit = TBM.attachmentCache.get(`${messageId}|${partName}`);
    if (!hit) throw Object.assign(new Error("附件缓存缺失，请重新调用 get_attachment"), { code: "BAD_REQUEST" });
    const start = index * hit.chunkSize;
    const slice = hit.bytes.subarray(start, start + hit.chunkSize);
    return { index, base64: TBM.bytesToBase64(slice) };
  },
});

TBM.bytesToBase64 = function bytesToBase64(bytes) {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
};
```

- [ ] **Step 6: 注册工具并跑测试**

`src/tools/contacts.ts`:

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";

export function registerContactsTool(mcp: McpServer, rpc: RpcClient): void {
  mcp.registerTool(
    "search_addressbook",
    {
      title: "搜索通讯录",
      description: "在 Thunderbird 通讯录中按姓名/邮箱模糊搜索联系人。",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ query, limit }) => {
      try {
        const contacts = await rpc.request("contacts.quickSearch", { query, limit: Math.min(limit ?? 10, 50) });
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, contacts }) }] };
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError("INTERNAL", String(e));
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code: err.code, message: err.message }) }], isError: true };
      }
    },
  );
}
```

`src/tools/index.ts` 追加：

```ts
import { registerAttachmentTool } from "./attachment.ts";
import { registerContactsTool } from "./contacts.ts";
// ... 在 registerAllTools 内：
  registerAttachmentTool(mcp, rpc);
  registerContactsTool(mcp, rpc);
```

Run: `node --test tests/attachment.test.ts && npx tsc -p tsconfig.json`
Expected: 2 PASS

- [ ] **Step 7: 真机验证附件一致性**

```bash
TOKEN="$(cat ~/.tbmail-mcp/token)"
# 1) 找一封带附件的邮件
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:8765/mcp --header "Authorization: $TOKEN" --method tools/call --tool-name search_messages --tool-arg has_attachment=true
# 2) 取 part_name 后落盘
npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:8765/mcp --header "Authorization: $TOKEN" --method tools/call --tool-name get_attachment --tool-arg id=<ID> --tool-arg part_name=<PART> --tool-arg file_name=probe.bin
sha256sum ~/Downloads/tbmail-mcp/probe.bin
```

Expected: 返回 `sha256` 与本地 `sha256sum` 一致，且文件大小等于返回的 `size`。

- [ ] **Step 8: 提交**

```bash
git add src/tools/attachment.ts src/util/chunk.ts src/tools/index.ts src/protocol/rpc.ts extension/adapters/messages.js tests/attachment.test.ts
git commit -m "feat(tools): 附件分块落盘与 search_addressbook"
```

---

### Task 8: 写能力（create_draft / move_message / mark_read / set_tags / delete_message）

**Files:**
- Create: `src/tools/write.ts`, `src/tools/schemas.ts`
- Modify: `src/tools/index.ts`, `extension/adapters/messages.js`
- Test: `tests/tools.write.test.ts`, `tests/negative.test.ts`

**Interfaces:**
- Produces 工具：`create_draft`、`move_message`、`mark_read`、`set_tags`、`delete_message`
- 扩展 op：`messages.saveMessage`、`messages.move`、`messages.update`、`messages.delete`、`messages.tags.list`（已存在）
- 常量：`MAX_IDS = 100`

- [ ] **Step 1: 写失败测试**

`tests/tools.write.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { buildDraftDetails, validateIds, filterKnownTags, buildDeleteArgs } from "../src/tools/write.ts";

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

test("validateIds 拒绝空数组与超过 100", () => {
  assert.throws(() => validateIds([]), (e: any) => e.code === "BAD_REQUEST");
  assert.throws(() => validateIds(Array.from({ length: 101 }, (_, i) => String(i))), (e: any) => e.code === "BAD_REQUEST");
  assert.deepEqual(validateIds(["1", "2"]), ["1", "2"]);
});

test("filterKnownTags 返回未知标签而不是静默丢弃", () => {
  const known = [{ key: "$label1", tag: "重要" }] as any;
  const r = filterKnownTags(["重要", "不存在"], known);
  assert.deepEqual(r, { known: ["重要"], unknown: ["不存在"] });
});

test("buildDeleteArgs 永不传 deletePermanently", () => {
  const a = buildDeleteArgs(["1"]);
  assert.deepEqual(a, { messageIds: ["1"] });
  assert.equal("deletePermanently" in a, false);
});
```

`tests/negative.test.ts`:

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { ALLOWED_OPS } from "../src/protocol/rpc.ts";
import { registerAllTools } from "../src/tools/index.ts";

test("白名单不含任何发信 op", () => {
  for (const op of ALLOWED_OPS) assert.doesNotMatch(op, /send/i);
});

test("注册的工具集不含 send_message", () => {
  const names: string[] = [];
  const fakeMcp = { registerTool: (name: string) => { names.push(name); return { remove() {} }; } } as any;
  const fakeRpc = { request: async () => ({}) } as any;
  registerAllTools(fakeMcp, fakeRpc);
  assert.deepEqual(names.sort(), [
    "create_draft", "delete_message", "get_attachment", "get_message", "list_folders",
    "mark_read", "move_message", "search_addressbook", "search_messages", "set_tags",
  ]);
  assert.equal(names.includes("send_message"), false);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/tools.write.test.ts tests/negative.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 src/tools/write.ts**

```ts
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";

export const MAX_IDS = 100;

export function validateIds(ids: string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new BridgeError("BAD_REQUEST", "ids 不能为空");
  if (ids.length > MAX_IDS) throw new BridgeError("BAD_REQUEST", `ids 最多 ${MAX_IDS} 条`);
  return ids;
}

export function buildDraftDetails(input: {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body_text: string;
  body_html?: string;
}) {
  const details: Record<string, unknown> = {
    to: input.to ?? [],
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject: input.subject,
  };
  if (input.body_html) {
    details.body = input.body_html;
    details.isPlainText = false;
  } else {
    details.plainTextBody = input.body_text;
    details.isPlainText = true;
  }
  return details;
}

export function filterKnownTags(tags: string[], known: Array<{ key: string; tag: string }>) {
  const byName = new Set(known.map((k) => k.tag));
  const byKey = new Set(known.map((k) => k.key));
  const knownTags: string[] = [];
  const unknown: string[] = [];
  for (const t of tags) (byName.has(t) || byKey.has(t) ? knownTags : unknown).push(t);
  return { known: knownTags, unknown };
}

export function buildDeleteArgs(ids: string[]) {
  return { messageIds: validateIds(ids) };
}

export function registerWriteTools(mcp: McpServer, rpc: RpcClient): void {
  const fail = (e: unknown) => {
    const err = e instanceof BridgeError ? e : new BridgeError("INTERNAL", String(e));
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code: err.code, message: err.message, retryable: err.retryable }) }], isError: true };
  };
  const ok = (obj: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...(obj as object) }) }] });

  mcp.registerTool(
    "create_draft",
    {
      title: "创建草稿（不发送）",
      description: "在草稿箱静默创建一封草稿，不会发送，也不会弹出撰写窗口。用户需手动在 Thunderbird 中发送。",
      inputSchema: {
        to: z.array(z.string()).optional(),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        subject: z.string(),
        body_text: z.string(),
        body_html: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const details = buildDraftDetails(args);
        const res = await rpc.request<any>("messages.saveMessage", { details, options: { mode: "draft" } }, 30_000);
        return ok({ draft_folder_path: res?.folder?.path, message_id: res?.id });
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "move_message",
    {
      title: "移动邮件",
      description: "把邮件移动到指定文件夹（最多 100 封）。",
      inputSchema: { ids: z.array(z.string()).min(1).max(MAX_IDS), to_folder: z.string() },
    },
    async ({ ids, to_folder }) => {
      try {
        validateIds(ids);
        const folder = await rpc.request<any>("folders.resolve", { path: to_folder });
        await rpc.request("messages.move", { messageIds: ids, folderId: folder.id });
        return ok({ moved: ids.length });
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "mark_read",
    {
      title: "标记已读/未读",
      description: "设置邮件的已读状态（最多 100 封）。",
      inputSchema: { ids: z.array(z.string()).min(1).max(MAX_IDS), read: z.boolean() },
    },
    async ({ ids, read }) => {
      try {
        validateIds(ids);
        for (const id of ids) await rpc.request("messages.update", { messageId: id, newProperties: { read } });
        return ok({ updated: ids.length });
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "set_tags",
    {
      title: "设置标签",
      description: "设置邮件标签（替换原有标签，最多 100 封）。未知标签会原样返回在 unknown_tags 中且不生效。",
      inputSchema: { ids: z.array(z.string()).min(1).max(MAX_IDS), tags: z.array(z.string()) },
    },
    async ({ ids, tags }) => {
      try {
        validateIds(ids);
        const known = (await rpc.request<Array<{ key: string; tag: string }>>("messages.tags.list", {})) ?? [];
        const { known: keep, unknown } = filterKnownTags(tags, known);
        if (unknown.length && keep.length === 0) {
          throw new BridgeError("UNKNOWN_TAG", `无有效标签: ${unknown.join(", ")}`);
        }
        for (const id of ids) await rpc.request("messages.update", { messageId: id, newProperties: { tags: keep } });
        return ok({ updated: ids.length, unknown_tags: unknown, applied_tags: keep });
      } catch (e) {
        return fail(e);
      }
    },
  );

  mcp.registerTool(
    "delete_message",
    {
      title: "删除邮件（进回收站）",
      description: "把邮件移入回收站，不做永久删除（最多 100 封）。",
      inputSchema: { ids: z.array(z.string()).min(1).max(MAX_IDS) },
    },
    async ({ ids }) => {
      try {
        await rpc.request("messages.delete", buildDeleteArgs(ids));
        return ok({ deleted: ids.length, moved_to_trash: true });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
```

- [ ] **Step 4: 扩展侧实现写 op**

在 `extension/adapters/messages.js` 追加：

```js
Object.assign(TBM.handlers, {
  "messages.saveMessage": async ({ details, options }) => {
    const saved = await messenger.messages.saveMessage(details, options || { mode: "draft" });
    return { id: saved && saved.id, folder: saved && saved.folder ? { path: saved.folder.path } : undefined };
  },
  "messages.update": async ({ messageId, newProperties }) => {
    await messenger.messages.update(messageId, newProperties);
    return {};
  },
  "messages.move": async ({ messageIds, folderId }) => {
    await messenger.messages.move(messageIds, folderId);
    return {};
  },
  "messages.delete": async ({ messageIds }) => {
    await messenger.messages.delete(messageIds);
    return {};
  },
});
```

- [ ] **Step 5: 注册写工具**

`src/tools/index.ts`：

```ts
import { registerWriteTools } from "./write.ts";
// ...
  registerWriteTools(mcp, rpc);
```

Run: `node --test "tests/**/*.test.ts" && npx tsc -p tsconfig.json`
Expected: 全部 PASS；`negative.test.ts` 断言工具集恰为 10 个且不含 `send_message`

- [ ] **Step 6: 真机验证（用户肉眼确认）**

```bash
TOKEN="$(cat ~/.tbmail-mcp/token)"
MCP="npx --yes @modelcontextprotocol/inspector --cli http://127.0.0.1:8765/mcp --header Authorization:$TOKEN"
$MCP --method tools/call --tool-name create_draft --tool-arg subject=MCP-草稿探针 --tool-arg body_text=这是一封由 MCP 创建的草稿 --tool-arg 'to[]=shixy@example.com'
```

Expected: TB 草稿箱出现「MCP-草稿探针」，**没有**发出任何邮件。随后验证 `mark_read`（未读→已读）、`set_tags`（用 `messages.tags.list` 里已有的标签名）、`move_message`（收件箱→自定义文件夹）、`delete_message`（进回收站）。

- [ ] **Step 7: 提交**

```bash
git add src/tools/write.ts src/tools/index.ts extension/adapters/messages.js tests/tools.write.test.ts tests/negative.test.ts
git commit -m "feat(tools): 草稿/移动/已读/标签/删除（进回收站）"
```

---

### Task 9: 安装器、体检、打包、pi 配置、文档

**Files:**
- Create: `scripts/install.mjs`, `scripts/uninstall.mjs`, `scripts/check.mjs`, `scripts/pack.mjs`
- Create: `docs/install.md`, `docs/troubleshooting.md`, `README.md`
- Modify: `package.json`（scripts: `install-bridge`、`uninstall-bridge`、`check`、`pack`、`xpi`）

**Interfaces:**
- Consumes: 全部前序产物
- Produces:
  - `node scripts/install.mjs` → 写 `~/.tbmail-mcp/`、native 清单、注册表、生成 token、打印 pi 配置片段
  - `node scripts/check.mjs` → 逐项输出 `OK/FAIL`：token 存在、注册表项存在、清单路径存在、端口可连、`/healthz` 返回 connected
  - `node scripts/pack.mjs` → `dist/tbmail-mcp.exe`（SEA）与 `dist/tbmail-mcp-<ver>.xpi`

- [ ] **Step 1: install.mjs**

```js
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const stateDir = path.join(os.homedir(), ".tbmail-mcp");
const hostExe = path.join(stateDir, "tbmail-mcp.exe");
const manifestPath = path.join(stateDir, "local.tbmail.mcp.json");

fs.mkdirSync(stateDir, { recursive: true });

requirePack();

function requirePack() {
  if (!fs.existsSync(path.join(root, "dist", "tbmail-mcp.exe"))) {
    console.error("缺少 dist/tbmail-mcp.exe，请先运行: node scripts/pack.mjs");
    process.exit(1);
  }
  fs.copyFileSync(path.join(root, "dist", "tbmail-mcp.exe"), hostExe);
}

const manifest = {
  name: "local.tbmail.mcp",
  description: "Thunderbird MCP bridge",
  path: hostExe,
  type: "stdio",
  allowed_extensions: ["tbmail-mcp@local"],
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

execFileSync("reg", ["add", "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp", "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], { stdio: "inherit" });

console.log(`
已安装。
- host:     ${hostExe}
- manifest: ${manifestPath}
- token:    ${path.join(stateDir, "token")}

下一步：
1) 在 Thunderbird 中安装扩展：dist/tbmail-mcp.xpi（附加组件 → 从文件安装）
2) 加 MCP 客户端配置（pi）：
   pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \\
     --header "Authorization: !cat ${path.join(stateDir, "token").replace(/\\\\/g, "/")}"
3) 重启 Thunderbird，然后运行：node scripts/check.mjs
`);
```

- [ ] **Step 2: check.mjs（体检，逐项判定）**

```js
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const stateDir = path.join(os.homedir(), ".tbmail-mcp");
const tokenFile = path.join(stateDir, "token");
const manifestPath = path.join(stateDir, "local.tbmail.mcp.json");
const results = [];
const mark = (name, ok, detail = "") => results.push({ name, ok, detail });

mark("token 文件存在", fs.existsSync(tokenFile));

let regOut = "";
try {
  regOut = execFileSync("reg", ["query", "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp"], { encoding: "utf8" });
} catch {}
mark("注册表项存在", regOut.includes("local.tbmail.mcp.json"), regOut.trim().split("\n")[0] ?? "");
mark("native 清单存在", fs.existsSync(manifestPath));

if (fs.existsSync(manifestPath)) {
  const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  mark("清单 host 可执行文件存在", fs.existsSync(m.path), m.path);
  mark("allowed_extensions 含 tbmail-mcp@local", (m.allowed_extensions ?? []).includes("tbmail-mcp@local"));
}

let health = null;
try {
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  const res = await fetch("http://127.0.0.1:8765/healthz", { headers: { authorization: token } });
  health = await res.json();
} catch (e) {
  health = null;
}
mark("MCP 端口 8765 可连", health !== null);
mark("扩展已连接（Thunderbird 运行中）", Boolean(health && health.connected));

for (const r of results) console.log(`${r.ok ? "OK  " : "FAIL"} ${r.name}${r.detail ? "  — " + r.detail : ""}`);
if (results.some((r) => !r.ok)) process.exit(1);
```

- [ ] **Step 3: pack.mjs（esbuild bundle → SEA exe + xpi）**

```js
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });

// 1) bundle 为 CJS（SEA 只吃 CJS 单文件）
execFileSync("npx", ["esbuild", "src/bridge/main.ts", "--bundle", "--platform=node", "--format=cjs", "--target=node22", "--outfile=dist/bridge.cjs", "--log-level=warning"], { cwd: root, stdio: "inherit", shell: true });

// 2) SEA blob
fs.writeFileSync(path.join(dist, "sea-config.json"), JSON.stringify({ main: path.join(dist, "bridge.cjs"), output: path.join(dist, "bridge.blob"), disableExperimentalSEAWarning: true }, null, 2));
execFileSync(process.execPath, ["--experimental-sea-config", "dist/sea-config.json"], { cwd: root, stdio: "inherit" });

// 3) 注入到 node.exe 副本
fs.copyFileSync(process.execPath, path.join(dist, "tbmail-mcp.exe"));
execFileSync("npx", ["--yes", "postject", "dist/tbmail-mcp.exe", "NODE_SEA_BLOB", "dist/bridge.blob", "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { cwd: root, stdio: "inherit", shell: true });

// 4) 冒烟：exe 在无参数时应 5s 内退出并写日志（stdin EOF）
// 5) 打包扩展 xpi（zip 内容在根）
const ver = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
execFileSync("bash", ["-lc", `cd extension && zip -qr ../dist/tbmail-mcp-${ver}.xpi . -x '.*'`], { cwd: root, stdio: "inherit" });
fs.copyFileSync(path.join(dist, `tbmail-mcp-${ver}.xpi`), path.join(dist, "tbmail-mcp.xpi"));
console.log("packed:", fs.readdirSync(dist).join(", "));
```

- [ ] **Step 4: 跑打包并冒烟验证 SEA 可执行**

```bash
node scripts/pack.mjs
echo "" | ./dist/tbmail-mcp.exe --port 0 --token-file ~/.tbmail-mcp/token
```

Expected: 进程启动后因 stdin EOF 立即退出（exit 0），且 `~/.tbmail-mcp/bridge.log` 新增 `native channel closed` 行。若 SEA 注入失败，退路见 `docs/spike-0-results.md` 记录。

- [ ] **Step 5: 写 README 与 docs（含验收清单）**

`README.md` 必须包含：一段架构图（ASCII）、10 个工具表、安装三步、`node scripts/check.mjs` 输出样例、以及"**本服务不能发信**"的显式声明。
`docs/troubleshooting.md` 必须包含：`THUNDERBIRD_NOT_CONNECTED` 的 4 个排查点（TB 是否运行 / 扩展是否启用 / 注册表项 / `bridge.log` 尾部）、401 的排查（token 文件与 `Authorization: !cat ...`）、8765 被占用的排查（`netstat -ano | findstr 8765`）。

- [ ] **Step 6: 提交**

**必须并入 install.mjs（spike 实测要求）**：

```js
// 侧载会被 TB 默认禁用（foreignInstall → userDisabled），必须显式放开自动禁用范围
// 注意：prefs.js 只能在 TB 完全退出时安全改写；install.mjs 应在写入前检测 TB 是否在跑并提示
const PREFS = path.join(profileDir, "prefs.js");
const ensurePref = (line) => {
  const cur = fs.existsSync(PREFS) ? fs.readFileSync(PREFS, "utf8") : "";
  if (cur.includes(line.split(",")[0])) return false;
  fs.appendFileSync(PREFS, `user_pref(${line});
`);
  return true;
};
ensurePref('"extensions.autoDisableScopes", 0');
```

并把 `xpinstall.signatures.required` **从安装步骤里删掉**（TB 159 默认不强制签名，实测 `signedState=-1` 可正常启用）。

```bash
git add scripts docs README.md package.json
git commit -m "feat(installer): 安装/卸载/体检/打包与文档"
```

---

### Task 10: 最终验收（对照 spec §12）

**Files:**
- Create: `docs/acceptance-2026-11-12.md`

- [ ] **Step 1: 自动化回归**

```bash
node --test "tests/**/*.test.ts" && npx tsc -p tsconfig.json
```

Expected: 全绿，0 fail

- [ ] **Step 2: 生命周期验收**

1. 完全退出 TB → `fetch /healthz` 连接被拒（服务随 TB 消失）
2. 启动 TB（不手动起任何进程）→ `node scripts/check.mjs` 全 OK
3. `pi mcp list` 显示 thunderbird connected

- [ ] **Step 3: 功能验收（spec §12 的 7 条逐条打勾）**

把每条结果（含截图路径或返回 JSON 片段）写入 `docs/acceptance-2026-11-12.md`，重点：
- `search_messages`/`get_message` 命中真实邮件
- `get_attachment` 的 sha256 与 `sha256sum` 一致
- `create_draft` 草稿箱可见且**无邮件发出**
- `delete_message` 进回收站（未永久删除）
- `tools/list` 不含 `send_message`

- [ ] **Step 4: 提交并交付**

```bash
git add docs/acceptance-2026-11-12.md
git commit -m "docs: 验收记录"
```

---

## 自检结果（写计划后回看 spec）

| spec 要求 | 落在哪个任务 |
|---|---|
| §4 架构与生命周期 | Task 4（宿主/HTTP）、Task 5（扩展连接与重连） |
| §5.1 扩展分层适配 | Task 5、7、8 |
| §5.2 权限（不含 send） | Task 5 Step 1 + Task 8 negative 测试 |
| §5.3 native 清单与注册表 | Task 0（spike）、Task 9（install.mjs） |
| §6 十个工具与错误契约 | Task 4（list_folders）、6、7（附件）、8 |
| §7 帧协议/分块/超时 | Task 1、2、7 |
| §8 安全（token/路径/日志） | Task 3、9（check.mjs） |
| §9 R1 签名风险、R7 exe 形态 | Task 0（已实测：R1 关闭、R7 关闭；新增 autoDisableScopes 要求） |
| §11 步骤 0–5 | Task 0–9 |
| §12 验收 | Task 10 |

已知计划内风险（不隐藏）：
- `messages.continueList` 在 TB 159 的分页语义需在 Task 6 Step 7 真机确认；若不可用则 `search_messages` 的单次上限依赖 `messagesPerPage`，`total_estimate` 标为近似。
- `messages.query` 的 `body`/`fullText` 依赖 Gloda 索引，未索引邮件可能漏检（spec R4 已记录，属可接受行为）。
- SEA 打包若失败，Task 9 Step 4 会暴露；退路需与用户确认（不允许擅自改为"常驻服务"架构）。
