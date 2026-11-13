# stdio 入口 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 `- [ ]` 跟踪。

**Goal:** 增加 `dist/stdio.cjs` 入口，让只支持 stdio 的 MCP 客户端（Claude Desktop 等）无需第三方代理即可接入 Thunderbird MCP 服务。

**Architecture:** 独立进程内的纯转发器：对客户端是 stdio MCP server（SDK `Server` + `StdioServerTransport`），对远端是 streamable HTTP MCP client（SDK `Client` + `StreamableHTTPClientTransport`）。主宿主的 stdio 被 native messaging 占用，所以只能是 proxy。

**Spec:** `docs/superpowers/specs/2026-11-13-stdio-proxy-design.md`

## Global Constraints

- **stdout 只能写 JSON-RPC 帧**；所有日志/提示走 stderr。
- 默认远端 `http://127.0.0.1:8765/mcp`（`TBMAIL_BRIDGE_URL` 覆盖）；默认 token `~/.tbmail-mcp/token`（`TBMAIL_TOKEN_FILE` 覆盖）。
- token 文件内容含 `Bearer ` 前缀，读取后整行作为 `Authorization` 头值。
- 不做工具名映射/参数改写/结果加工；不实现 resources/prompts。
- 失败必须快速退出并给出可读原因（token 缺失/非法、连不上、401），不得静默或挂起。
- TS 只用可擦除语法、相对 import 带 `.ts` 后缀；测试 `node:test`。
- 不修改既有 `src/bridge/**`、`src/tools/**`、`src/protocol/**`、`extension/**` 的行为。

---

### Task 1: stdio proxy 核心 + 配置

**Files:**
- Create: `src/stdio/config.ts`、`src/stdio/main.ts`
- Test: `tests/stdio-config.test.ts`

**Interfaces:**
- `loadConfig(env?: NodeJS.ProcessEnv): { url: URL; token: string }`（token 为含 `Bearer ` 的完整头值；缺失/格式非法抛 `BridgeError("PERMISSION_DENIED")`；URL 非法抛 `BridgeError("BAD_REQUEST")`）
- 入口 `main()`：连远端 → 起 stdio server → 正常运行时继续服务

- [ ] Step 1: 写失败测试

```ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/stdio/config.ts";

function tokenFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-stdio-"));
  const f = path.join(dir, "token");
  fs.writeFileSync(f, content);
  return f;
}

test("默认读 ~/.tbmail-mcp/token 与默认 URL", () => {
  const t = tokenFile("Bearer " + "a".repeat(43));
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t });
  assert.equal(c.url.href, "http://127.0.0.1:8765/mcp");
  assert.match(c.token, /^Bearer [A-Za-z0-9_-]{43}$/);
});

test("env 覆盖 URL", () => {
  const t = tokenFile("Bearer " + "b".repeat(43));
  const c = loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t, TBMAIL_BRIDGE_URL: "http://127.0.0.1:9999/custom" });
  assert.equal(c.url.href, "http://127.0.0.1:9999/custom");
});

test("token 缺失抛 PERMISSION_DENIED", () => {
  assert.throws(() => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: "/nope/token" }), (e: any) => e.code === "PERMISSION_DENIED");
});

test("token 格式非法抛 PERMISSION_DENIED", () => {
  const t = tokenFile("Bearer short");
  assert.throws(() => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t }), (e: any) => e.code === "PERMISSION_DENIED");
});

test("URL 非法抛 BAD_REQUEST", () => {
  const t = tokenFile("Bearer " + "c".repeat(43));
  assert.throws(() => loadConfig({ ...process.env, TBMAIL_TOKEN_FILE: t, TBMAIL_BRIDGE_URL: "not a url" }), (e: any) => e.code === "BAD_REQUEST");
});
```

- [ ] Step 2: 跑测试确认失败 `node --test tests/stdio-config.test.ts`
- [ ] Step 3: 实现 `config.ts`（复用 `src/bridge/token.ts` 的 `readToken`；用 `BridgeError`）
- [ ] Step 4: 实现 `main.ts`（纯转发，见 spec §3.1；远端连不上/401 → stderr + exit 1）
- [ ] Step 5: 跑测试 + `npx tsc -p tsconfig.json`
- [ ] Step 6: commit

---

### Task 2: e2e（真进程）+ 打包 + 文档

**Files:**
- Test: `tests/stdio.e2e.test.ts`
- Modify: `scripts/pack.mjs`（增加 `dist/stdio.mjs` + `dist/stdio.cjs`）、`package.json`（`st dio` script）、`docs/mcp-clients.md`、`README.md`

**Interfaces:**
- Consumes: Task 1 的入口与配置
- Produces: `dist/stdio.cjs` 可直接作为 stdio MCP 入口；文档给出各客户端配置片段

- [ ] Step 1: 写 e2e（假远端 = 用 SDK 起一个只有 `ping_tool` 的 HTTP MCP server；spawn `node --experimental-strip-types src/stdio/main.ts`，env 指向假远端与临时 token）
  断言：
  - `tools/list` 拿到 `ping_tool`
  - `tools/call {name:"ping_tool", arguments:{echo:"hi"}}` 返回远端结果（参数确实透传）
  - 远端要求错误 token（401）时，子进程非 0 退出且 stderr 含 `401` 与可读指引
  - 子进程 stdout 逐行 `JSON.parse` 全部成功（无日志噪音）
- [ ] Step 2: 跑 e2e 确认红（入口未实现时）
- [ ] Step 3: 按需修正实现
- [ ] Step 4: `scripts/pack.mjs` 增加 stdio 产物；`node scripts/pack.mjs` 后 `node --check dist/stdio.cjs`
- [ ] Step 5: 文档更新（Claude Desktop 用 `command: node` + `args: [stdio.cjs 绝对路径]`）
- [ ] Step 6: 全量 `node --test "tests/**/*.test.ts"` + tsc + commit

---

## 自检

| spec 要求 | 任务 |
| --- | --- |
| stdio → HTTP 纯转发 | Task 1 |
| 配置（URL/token/env 覆盖） | Task 1 |
| 失败语义（缺失/连不上/401 快速退出） | Task 1（实现）+ Task 2（e2e 证明） |
| stdout 无噪音 | Task 2（逐行 JSON.parse 断言） |
| 打包与文档 | Task 2 |

已知风险：SDK `Server` 对 `tools/list` 的响应会重新序列化（透传 `inputSchema` 原样），若某些客户端的 schema 兼容性有问题，需在 e2e 里断言 `inputSchema` 字段逐字相等。
