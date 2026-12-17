# 发送邮件 + 逐工具开关 实施计划

> **For agentic workers:** 按任务顺序执行，每任务先写失败测试（Red）→ 最小实现（Green）→ 全量检查 → commit。步骤用 `- [ ]` 跟踪。

**Goal:** 新增第 11 个工具 `send_message`（直接发送、默认禁用、带审计），并在 Thunderbird 选项页逐工具启用/禁用 11 个工具，开关实时生效。

**Architecture:** 扩展 `browser.storage.local` 是开关唯一真相源；宿主启动/重连时 `settings.get` 拉全量快照，扩展变化时推 `notify settings.changed` 帧；宿主内存持快照（未加载前 fail-closed），每个 MCP 会话的工具注册与 `tools/list` 均按快照过滤，被禁用工具调用返回 `TOOL_DISABLED`；发信走 `messages.sendMessage` op，审计写 `~/.tbmail-mcp/send-audit.log`。

**Spec:** `docs/superpowers/specs/2026-12-17-tool-switches-and-send-design.md`；术语 `GLOSSARY.md`；ADR 0001/0002。

## Global Constraints

- 11 个工具名固定：`search_messages` `get_message` `get_attachment` `list_folders` `search_addressbook` `create_draft` `move_message` `mark_read` `set_tags` `delete_message` `send_message`。
- 默认开关：10 个既有工具 `true`，`send_message` `false`。
- 宿主在快照未加载时必须 fail-closed（全部视为禁用），绝不写任何设置文件；MCP 侧不得出现任何读写开关/token 的工具。
- `TOOL_DISABLED` 加入两侧错误码白名单（9→10，`retryable=false`）；宿主的 `ERROR_CODES` 是唯一来源，扩展 `rpc.js` 同步。
- manifest 权限精确 11 项：原 9 项 + `messages.send` + `storage`；仍禁止 `compose.send`、`deletePermanently`。
- 开关切换只影响之后的新调用；在飞调用跑完（不中止）。
- 审计日志不记正文、不记 token；subject 全量记录。
- TS 只用可擦除语法、相对 import 带 `.ts` 后缀；扩展侧纯 JS 无构建；测试 `node --test`（脚本 `npm test` 带 `--experimental-strip-types`）。
- 扩展改动必须重启 Thunderbird 才生效（真机验收时注意）。

---

### Task 0: 真机 / schema 探测 `messages.sendMessage`

**Purpose:** 在写发信代码前确定 TB 159 的 `sendMessage` 入参字段（纯文本/HTML 如何区分）与在线/离线行为（返回值、能否区分进发件箱）。

- [ ] Step 1: 从 TB 安装目录的 `omni.ja`（`modules/` 下 messages schema JSON，或 `messenger.messages.sendMessage` 的 WebIDL/文档）核对 `sendMessage` 的 details/options 字段（`body`/`isPlainText`/`isHtml` 位置）。
- [ ] Step 2: 若 schema 仍不确定在线/离线判定，写一个最小探测（临时扩展 handler 或 about:debugging console 直接调 `messenger.messages.sendMessage` 给本人地址，分别在在线与「文件→离线」模式下观察返回值/抛错，随后清理测试邮件）。
- [ ] Step 3: 把结论回填到 `docs/superpowers/specs/2026-12-17-tool-switches-and-send-design.md` §3.1「实现前核对」处（字段形状 + `delivered` 判定方式）。
- [ ] Step 4: commit `docs: sendMessage 真机探测结论`

---

### Task 1: 协议增量 + 宿主设置状态

**Files:**
- Modify: `src/protocol/errors.ts`、`src/protocol/frames.ts`、`src/protocol/rpc.ts`、`extension/rpc.js`（错误码同步）
- Create: `src/bridge/settings.ts`
- Test: `tests/settings.test.ts`

**Interfaces:**
- `ERROR_CODES` 新增 `"TOOL_DISABLED"`（不在 `RETRYABLE`）。
- `Frame` 联合新增 `| { t: "notify"; event: string; data: unknown }`。
- `ALLOWED_OPS` 新增 `"settings.get"`、`"messages.sendMessage"`。
- `src/bridge/settings.ts`：
  - `TOOL_NAMES: readonly string[]`（11 个，读/写/发送顺序）
  - `DEFAULT_SWITCHES: Readonly<Record<string, boolean>>`（10 true + `send_message:false`）
  - `parseToolsSnapshot(input: unknown): Record<string, boolean> | null` — 仅当 `input.tools` 是对象且 11 个键全是 boolean 时返回规范化副本，否则 `null`（多余键忽略）
  - `class ToolSwitches`：`snapshot(): Readonly<Record<string, boolean>>`；`loaded: boolean`；`isEnabled(name: string): boolean`（未加载或未知工具 → false）；`apply(input: unknown): { accepted: boolean; changed: boolean }`；`onChange(cb: () => void): () => void`
  - `loadSettings(rpc: RpcClient, switches: ToolSwitches, log: { info(m: string): void; warn(m: string): void }, opts?: { retryDelayMs?: number }): Promise<boolean>` — `rpc.request("settings.get", {}, 10_000)` → `switches.apply(res)`；失败重试一次；成功返回 true，否则 warn 且返回 false（保持当前快照/fail-closed）

- [ ] Step 1: 写失败测试 `tests/settings.test.ts`：默认 `isEnabled` 全 false；`apply` 合法快照后生效并触发 onChange；形态非法（缺键、非布尔、非对象）被拒绝且不改状态；`loadSettings` 用 fake rpc：成功应用、首次失败重试成功、两次失败返回 false 且保持 fail-closed；`Frame` 编解码接受 `notify`；`RpcClient.feed` 忽略 `notify`。
- [ ] Step 2: 跑 `node --test tests/settings.test.ts` 确认红。
- [ ] Step 3: 实现上述接口；同步 `extension/rpc.js` 的 `TBM.ERROR_CODES` 加 `TOOL_DISABLED`。
- [ ] Step 4: `node --test tests/settings.test.ts tests/frames.test.ts tests/rpc.test.ts tests/ops-coverage.test.ts`；`npx tsc -p tsconfig.json` 若失败仅允许因 ops-coverage（新 op 尚无扩展 handler，Task 4 补齐；此测试允许暂时红，记录在进度里，Task 4 必须转绿）。
- [ ] Step 5: commit `feat(protocol): TOOL_DISABLED、notify 帧、settings 状态`

---

### Task 2: 宿主侧工具门控 + `send_message` 工具 + 审计

**Files:**
- Create: `src/bridge/audit.ts`、`src/tools/send.ts`、`src/tools/gate.ts`
- Modify: `src/tools/index.ts`、`src/bridge/server.ts`、`src/tools/read.ts`（仅导出 `okResult` 或复用 `toErrorResult`）
- Test: `tests/audit.test.ts`、`tests/tools.send.test.ts`、`tests/gating.test.ts`

**Interfaces:**
- `src/bridge/audit.ts`：`type SendAuditEntry = { ts: string; tool: "send_message"; to: string[]; cc: string[]; bcc: string[]; subject: string; body_chars: number; ok: boolean; code?: string; delivered?: "submitted" | "queued" }`；`appendSendAudit(entry: SendAuditEntry, opts?: { file?: string; maxBytes?: number }): void` — 一行 JSON + `\n`；超过 5MB 轮转 `.1`；写失败吞掉；默认文件 `path.join(STATE_DIR, "send-audit.log")`；压平换行防伪造行。
- `src/tools/gate.ts`：
  - `toolDisabledResult(name: string): ToolResult` → 与 `toErrorResult` 同形：`{ok:false, code:"TOOL_DISABLED", message:"该工具已在 Thunderbird 选项页中被禁用", retryable:false}`，`isError:true`。
  - `type SwitchView = { isEnabled(name: string): boolean }`
  - `type GatedRegistrar = (name: string, config: unknown, cb: (...a: any[]) => any) => unknown`（包装 `mcp.registerTool`：handler 入口先查 `switches.isEnabled(name)`，禁用时直接返回 `toolDisabledResult(name)`，不调用 rpc）。
- `src/tools/send.ts`：`registerSendTool(mcp, rpc, deps: { audit?: (e: SendAuditEntry) => void })`
  - zod：`to: z.array(z.string().min(1)).min(1)`、`cc/bcc` 可选默认 `[]`，`to+cc+bcc ≤ 100`（超限 `BAD_REQUEST`）；`subject: z.string()`；`body: z.string()`；`is_html: z.boolean().default(false)`；地址仅按扩展判定的形状透传（不做邮箱正则校验——用户可手输新地址，TB 自己判）。
  - 调 `rpc.request("messages.sendMessage", { to, cc, bcc, subject, body, is_html }, 60_000)`；扩展返回 `{ delivered, queued_to_outbox, message_id? }` → 回 `{ ok:true, delivered, queued_to_outbox, ...(message_id!==undefined ? {message_id}:{}) }`。
  - 成功与失败（`toErrorResult` 的 code）都调 `audit`（默认 `appendSendAudit`），审计异常不得影响工具结果。
  - description 必须写明：「成功只表示邮件已提交给 Thunderbird 发送流程（或排队进入发件箱），不代表对方已收到」。
- `src/tools/index.ts`：`registerAllTools(mcp, rpc, deps: { saveRoot?: string; switches?: SwitchView; audit?: (e: SendAuditEntry) => void })` — `switches` 缺省视为全开（仅单测便利）；真实路径由 `createBridgeServer` 传入。
- `src/bridge/server.ts`：`createBridgeServer(deps: { rpc; switches?: ToolSwitches; audit?: ... })`：
  1. 用 `GatedRegistrar` 包装 `mcp.registerTool` 后注册全部 11 个工具（`registerAllTools` 增加 `send_message`）。
  2. 安装 `tools/list` 过滤：SDK 1.32 `McpServer` 无公开过滤钩子 → 注册完成后捕获 `(mcp.server as any)._requestHandlers.get("tools/list")`，`mcp.server.setRequestHandler(ListToolsRequestSchema, async (req, extra) => { const r = await orig(req, extra); return { tools: r.tools.filter(t => switches ? switches.isEnabled(t.name) : true) }; })`；在 `gate.ts` 封装成 `installToolListFilter(mcp, switches)`，并加注释说明依赖 SDK 内部字段、由 `tests/gating.test.ts`（真 SDK + InMemoryTransport）兜底。
  3. `switches?.onChange(() => mcp.server.sendToolListChanged())`；通过 `mcp.server.onclose = unsub` 清理订阅。
  4. `INSTRUCTIONS` 更新：说明 11 工具含 `send_message`、工具可在 Thunderbird 选项页被禁用（禁用时返回 `TOOL_DISABLED`）、成功≠送达。

- [ ] Step 1: 写失败测试
  - `tests/audit.test.ts`：写条目一行 JSON、字段齐全、不含 `body` 键；超 `maxBytes` 轮转 `.1`；换行被压平。
  - `tests/tools.send.test.ts`：用 fake rpc 断言 op/args（`is_html` 默认 false）；`to` 空 → `BAD_REQUEST` 且不调 rpc；总地址 >100 → `BAD_REQUEST`；扩展回 `submitted` / `queued` 映射正确；rpc 抛 `THUNDERBIRD_NOT_CONNECTED` 时仍写审计 `ok:false, code`。
  - `tests/gating.test.ts`：用 `@modelcontextprotocol/sdk` 的 `Client` + `InMemoryTransport.createLinkedPair()` 连真 `createBridgeServer`：
    - fail-closed（`switches` 未加载）时 `listTools()` 为空；
    - `apply` 默认快照后 `listTools()` 为 10 个（无 `send_message`）；
    - 对已禁用工具 `callTool` 得到 `ok:false, code:"TOOL_DISABLED"`（文本可 JSON.parse）；
    - 启用 `send_message` 后客户端收到 `notifications/tools/list_changed` 且 `listTools()` 为 11；
    - 在飞调用：handler 阻塞（fake rpc 挂起），期间禁用该工具，放行后该调用仍成功返回，下一次调用返回 `TOOL_DISABLED`。
- [ ] Step 2: 跑三个测试确认红。
- [ ] Step 3: 实现 audit / gate / send / index / server；`negative.test.ts` 需按 Task 5 更新（本任务先保证 gating/send/audit 绿）。
- [ ] Step 4: `node --test tests/audit.test.ts tests/tools.send.test.ts tests/gating.test.ts tests/tools.read.test.ts tests/tools.write.test.ts` + `npx tsc -p tsconfig.json`。
- [ ] Step 5: commit `feat(tools): 工具门控、send_message 与发送审计`

---

### Task 3: main.ts 接线（拉取快照 / 处理 notify）

**Files:**
- Modify: `src/bridge/main.ts`、`tests/http.e2e.test.ts`（假扩展应答 `settings.get`）
- Test: 复用 `tests/http.e2e.test.ts` 假扩展骨架

**Interfaces:**
- `main.ts`：创建 `const switches = new ToolSwitches()`；`startHttp({..., createServer: () => createBridgeServer({ rpc, switches }) })`。
- 收帧循环：
  - `f.t === "hello"`：`rpc.setConnected(true)` 后 `void loadSettings(rpc, switches, logger)`（每次 hello/重连都重拉）。
  - `f.t === "notify"`：仅当 `f.event === "settings.changed"` 时 `switches.apply(f.data)`；`accepted=false` 记 `logger.warn("settings.changed 形态非法，已忽略")`；接受则 `logger.info("settings updated: enabled=" + n + "/11")`（只记计数，不记其它内容）。
- 假扩展（`tests/http.e2e.test.ts` 中的 fake extension）收到 `settings.get` 必须回 `{t:"res", id, ok:true, data:{tools:<默认 10 开 1 关>}}`，否则既有 e2e 会因 fail-closed 全部工具不可见而红。

- [ ] Step 1: 更新 `tests/http.e2e.test.ts` 假扩展：应答 `settings.get`；新增一条用例：先发 hello（假扩展回默认快照）→ `tools/list` 10 个；再推 `{t:"notify", event:"settings.changed", data:{tools:{...全部 true}}}` → 新会话/同会话 `tools/list` 11 个；推非法 data 不影响列表。
- [ ] Step 2: 跑 `node --test tests/http.e2e.test.ts` 确认新增用例红（此时 main 尚不拉取/不处理 notify，且 10 个旧用例可能已因 fail-closed 变红——属预期）。
- [ ] Step 3: 实现 main.ts 接线。
- [ ] Step 4: `node --test tests/http.e2e.test.ts tests/stdio.e2e.test.ts` 全绿；`npx tsc -p tsconfig.json`。
- [ ] Step 5: commit `feat(bridge): 启动拉取工具开关并处理 settings.changed`

---

### Task 4: 扩展侧（storage.js / sendMessage / settings.get / notify / manifest）

**Files:**
- Create: `extension/storage.js`
- Modify: `extension/manifest.json`、`extension/rpc.js`、`extension/background.js`、`extension/adapters/messages.js`
- Test: `tests/extension-storage.test.ts`（`node:vm` 加载 `extension/storage.js` + 假 `browser.storage.local`）、`tests/ops-coverage.test.ts`、`tests/negative.test.ts`、`tests/message-id-contract.test.ts`（若受影响）

**Interfaces:**
- `extension/storage.js`：`TBM.TOOL_NAMES`（11 个，读/写/发送顺序）；`TBM.DEFAULT_SWITCHES`（10 true + `send_message:false`）；`TBM.storageKey = "toolSwitches"`；
  - `TBM.storage.read()` → `Promise<Record<string,boolean>>`：从 `browser.storage.local.get("toolSwitches")` 起默认值补齐、只收 boolean、忽略未知键；
  - `TBM.storage.setToolSwitch(name, value)` / `setAll(value)` / `resetDefaults()`：整对象写回同一键。
- `extension/rpc.js`：`TBM.handlers["settings.get"] = () => TBM.storage.read().then((tools) => ({ tools }))`；`TBM.ERROR_CODES` 加 `TOOL_DISABLED`。
- `extension/background.js`：
  - `browser.storage.onChanged.addListener((changes, area) => { if (area !== "local" || !changes.toolSwitches) return; TBM.storage.read().then((tools) => post({ t: "notify", event: "settings.changed", data: { tools } })); })`（未连接时 `post` 返回 false 静默跳过；连上后宿主自己会 `settings.get`）。
  - `browser.runtime.onMessage.addListener((msg) => { if (msg && msg.type === "status") return Promise.resolve({ connected: hostPort !== null, version: browser.runtime.getManifest().version }); })`（其它消息返回 undefined）。
- `extension/adapters/messages.js`：新增 `TBM.messages.sendMessage(args)` 与 `TBM.handlers["messages.sendMessage"]`：
  - 按 Task 0 结论构造 details/options（`to/cc/bcc/subject/body`、HTML 或纯文本字段）；
  - 按 Task 0 结论判定在线/离线并返回 `{ delivered: "submitted"|"queued", queued_to_outbox, message_id? }`；
  - 扩展侧自校验：`to` 非空数组、总地址 ≤100，违反抛 `BAD_REQUEST`；TB 抛错按 `toWriteError` 同思路翻译（翻译不出走 INTERNAL）。
- `extension/manifest.json`：`permissions` 加 `"messages.send"`、`"storage"`；加 `"options_ui": { "page": "options.html", "open_in_tab": false }`；`background.scripts` 在最前加 `"storage.js"`；description 改为「为本地 MCP 服务提供 Thunderbird 邮件读写与发送能力」。

- [ ] Step 1: 写失败测试：`tests/extension-storage.test.ts`（vm 沙箱 + 假 `browser.storage.local`）：空存储→默认 11 项；部分存储→补齐；未知键/非布尔被丢弃；`setToolSwitch`/`setAll`/`resetDefaults` 写回完整对象；`read()` 返回副本。
- [ ] Step 2: 更新 `tests/ops-coverage.test.ts`（新 op `settings.get`/`messages.sendMessage` 有 handler）与 `tests/negative.test.ts`：
  - `EXPECTED_TOOLS` 改为 11 个且**必须含** `send_message`；
  - 权限断言改为精确 11 项（含 `messages.send`、`storage`）；继续禁止 `compose.send`；
  - 源码扫描规则调整：`messages.sendMessage` 只允许出现在 `extension/adapters/messages.js` 与 `src/tools/send.ts`、`tests/` 之外的白名单文件；`compose.send` 与 `deletePermanently` 仍全局禁止；`scanSource` 自证用例同步更新；
  - 新增断言：工具集合里不存在任何名字匹配 `/setting|toggle|switch/i` 的工具（ADR-0002）。
  - 扩展侧 handler/适配器测试：`tests/extension-write.test.ts` 或新增 `tests/extension-send.test.ts` 用假 `messenger.messages.sendMessage` 验证 details 形状与 submitted/queued 映射（按 Task 0 结论）。
- [ ] Step 3: 跑这些测试确认红。
- [ ] Step 4: 实现 storage.js / manifest / rpc.js / background.js / adapters/messages.js。
- [ ] Step 5: `npm test` 全量绿 + `npx tsc -p tsconfig.json`。
- [ ] Step 6: commit `feat(extension): 工具开关存储、sendMessage、settings.get 与选项页注册`

---

### Task 5: 选项页（options.html / options.js / options.css）

**Files:**
- Create: `extension/options.html`、`extension/options.js`、`extension/options.css`
- Test: `tests/options-page.test.ts`（静态断言）

**Interfaces:**
- `options.html`：顶部只读状态行 `#status`（`MCP 宿主：已连接（vX）/未连接`）；三个总按钮（全部启用 / 全部停用 / 恢复默认）；三个分组（读 / 写 / 发送）仅作展示分组、不设组级状态；每个工具一行：`<input type="checkbox" data-tool="<name>">` + 名称 + 中文说明；`send_message` 行附提示「开启后 AI 可直接发出邮件」；引入 `options.css` + `storage.js` + `options.js`（无内联脚本）。
- `options.js`：加载时 `TBM.storage.read()` 渲染勾选并 `browser.runtime.sendMessage({type:"status"})` 填状态行（失败显示「未连接」）；每次 change 调 `TBM.storage.setToolSwitch(name, checked)`；三个按钮分别 `setAll(true)` / `setAll(false)` / `resetDefaults()` 并重渲染；不提供「保存」按钮。
- 说明文案在 `options.js` 的 `TOOL_META`（11 项 name/label/desc）里，与 `TBM.TOOL_NAMES` 对齐。

- [ ] Step 1: 写 `tests/options-page.test.ts`：读 `options.html`/`options.js` 文本断言：11 个 `data-tool` 全覆盖；无 `<script>` 内联代码；引用 `options.css`、`storage.js`、`options.js`；包含 `id="status"` 与三个按钮 id/文案；`options.js` 的 `TOOL_META` 键集合 = `TOOL_NAMES`。
- [ ] Step 2: 实现三文件。
- [ ] Step 3: `npm test` 全绿 + `npx tsc -p tsconfig.json`。
- [ ] Step 4: commit `feat(extension): 工具开关选项页`

---

### Task 6: 打包、文档与收尾

**Files:**
- Modify: `docs/install.md`、`README.md`、`docs/troubleshooting.md`、`docs/mcp-clients.md`（如需）、`docs/acceptance-2026-11-13.md` 不改（历史验收）
- Create: `docs/acceptance-2026-12-17-tool-switches-and-send.md`（真机验收记录，Task 7 填写）

- [ ] Step 1: 文档：README 工具表加 `send_message`（注明默认禁用、成功≠送达）与选项页开关说明；install.md 写「装完重启 TB → 附加组件管理器 → 选项 → 勾选所需工具（send_message 默认关）」；troubleshooting 加 `TOOL_DISABLED` 与离线发送两条。
- [ ] Step 2: `npm run pack` → 确认 xpi 文件列表包含 `options.html`/`options.js`/`options.css`/`storage.js`；`node --check dist/stdio.cjs`、`node --check dist/bridge.cjs`。
- [ ] Step 3: `npm test`（全量）+ `npx tsc -p tsconfig.json` + `node scripts/check.mjs`（若需要真实环境跳过则说明）。
- [ ] Step 4: commit `docs: 发送与工具开关文档、打包验证`

---

### Task 7: 真机验收（需用户参与）

按 spec §7 逐条执行并把结果写入 `docs/acceptance-2026-12-17-tool-switches-and-send.md`：

- [ ] 1. 重新打包并侧载更新后的扩展（`extension/` 目录同步到 profile 的 `extensions/tbmail-mcp@local/` 或解压 xpi），重启 TB；附加组件管理器出现「选项」按钮。
- [ ] 2. 打开选项页：11 个开关（10 开 1 关）、连接状态行显示已连接；`pi mcp list` / `tools/list` 为 10 个工具。
- [ ] 3. 开启 `send_message` → 客户端 `tools/list` 变为 11 个（收到 list_changed）。
- [ ] 4. 关闭 `search_messages` → 从 `tools/list` 消失，直接调用返回 `TOOL_DISABLED`。
- [ ] 5. 发一封测试邮件给自己：`delivered:"submitted"`；收件箱收到；`~/.tbmail-mcp/send-audit.log` 新增一行且无正文。
- [ ] 6. 离线模式下发送：`delivered:"queued"`, `queued_to_outbox:true`，发件箱可见，上线后发出。
- [ ] 7. 全部停用 → 工具列表为空、客户端连接仍在；恢复默认 → 10 开 1 关。
- [ ] 8. 重启 TB 后开关状态保持。
- [ ] 9. 结果写入验收文档并 commit。

---

## 自检

| spec 要求 | 任务 |
| --- | --- |
| `send_message` 契约（入参/出参/描述/成功语义） | Task 0（探测）+ Task 2（工具层）+ Task 4（扩展适配器） |
| `TOOL_DISABLED` 错误码 | Task 1 + Task 2 |
| 11 个逐工具开关、默认 10 开 1 关 | Task 1 + Task 2 + Task 4 |
| 扩展 storage.local 唯一真相源、宿主不落盘 | Task 1 + Task 3 + Task 4 |
| `settings.get` op + `notify settings.changed` 帧 | Task 1 + Task 3 + Task 4 |
| fail-closed、非法通知丢弃 | Task 1 + Task 3 |
| 禁用工具从 tools/list 消失 + list_changed + 旧调用 TOOL_DISABLED | Task 2（真 SDK 测试）|
| 在飞调用跑完 | Task 2（gating 测试）|
| 选项页（三组、三按钮、状态行、零构建、无内联脚本） | Task 5 |
| 审计日志（5MB 轮转、不含正文） | Task 2 |
| manifest 权限 11 项 + options_ui | Task 4 |
| MCP 侧无设置类工具（ADR-0002） | Task 4（negative 断言） |
| 文档 / 打包 / 真机验收 | Task 6 + Task 7 |

已知风险：Task 2 的 `tools/list` 过滤依赖 SDK 私有字段 `_requestHandlers`（SDK 1.32 无公开钩子），由 `tests/gating.test.ts` 用真实 SDK + InMemoryTransport 兜底；若升级 SDK 后该测试红，需改为在 SDK 层提供过滤或换实现路径。
