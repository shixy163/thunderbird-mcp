# 发送邮件 + 逐工具开关 —— 设计规格

- 日期：2026-12-17
- 状态：已与用户确认
- 前置：`2026-11-12-thunderbird-mcp-design.md`（v1，10 工具、无发信、无选项页）
- 术语：见仓库根 `GLOSSARY.md`；决策见 `docs/adr/0001`、`docs/adr/0002`

---

## 1. 目标

1. 新增第 11 个工具 `send_message`：AI 可直接发送邮件（纯文本或 HTML，仅默认身份，第一版不支持附件）。
2. 在 Thunderbird 附加组件管理器的「选项」页逐工具启用/禁用 11 个工具，开关立即对已连接的 MCP 客户端生效。
3. 默认：现有 10 个工具全部启用，`send_message` 默认禁用。
4. 「发送」必须可审计、语义不夸大（提交 ≠ 投递）。

## 2. 决策台账

| # | 决策 | 依据 |
|---|---|---|
| S1 | **逐工具独立开关**，共 11 个布尔；不设预设档位（不用「只读/标准/完整」这类三档） | 用户明确；组按钮只做批量操作 |
| S2 | 开关入口为 `options_ui` 选项页（纯静态 `options.html` + `options.js`，零构建，中文） | 用户明确；与扩展侧无构建保持一致 |
| S3 | 开关状态唯一真相源 = 扩展 `browser.storage.local`；宿主内存持快照，不落盘 | 用户明确；见 ADR-0001 |
| S4 | 关闭的工具从 `tools/list` 消失并触发 `notifications/tools/list_changed`；调用它返回结构化 `TOOL_DISABLED` | 模型会缓存旧列表，需可读原因 |
| S5 | 所有工具都被关时宿主仍运行，但工具列表为空（扩展不主动断开 native 连接） | 客户端不出现错误态 |
| S6 | MCP 侧没有任何修改/读取开关或 token 的工具或资源 | 用户明确；见 ADR-0002 |
| S7 | 开关切换只影响之后的新调用；在飞调用跑完 | 避免写操作半截状态 |
| S8 | `send_message` 为直接发送（无 confirm 参数），仅默认身份、无附件、无频率或收件人限制 | 用户明确 |
| S9 | 默认 10 开 1 关；选项页另有「全部启用 / 全部停用 / 恢复默认」与只读连接状态行 | 用户明确 |
| S10 | 离线时接受发送（进发件箱），返回 `delivered:"queued"`；在线为 `"submitted"` | 符合 TB 自身语义 |
| S11 | 发送审计日志 `~/.tbmail-mcp/send-audit.log`，5MB 轮转，不记正文 | 用户明确 |

## 3. 工具契约（增量）

### 3.1 `send_message`（新，第 11 个工具）

入参：

| 参数 | 类型 | 约束 |
|---|---|---|
| `to` | `string[]` | 必填，至少 1 个；与 cc/bcc 合并最多 100 个地址 |
| `cc` / `bcc` | `string[]` | 可选 |
| `subject` | `string` | 必填，允许空串 |
| `body` | `string` | 必填 |
| `is_html` | `boolean` | 可选，默认 `false` |

出参（成功）：

```json
{ "ok": true, "delivered": "submitted", "queued_to_outbox": false, "message_id": "<TB 返回值；可能缺失>" }
```

- `delivered`：`"submitted"`（在线，已交给 TB 发送流程）或 `"queued"`（离线，进发件箱）。
- `queued_to_outbox`：`delivered === "queued"` 时为 `true`。
- 工具 description 必须写明：「成功只表示邮件已提交给 Thunderbird 发送流程（或排队进入发件箱），不代表对方已收到」。
- 失败走统一错误契约（`BAD_REQUEST` / `THUNDERBIRD_NOT_CONNECTED` / `THUNDERBIRD_TIMEOUT` / `INTERNAL` 等）。
- 底层：扩展 handler `messages.sendMessage`；扩展 adapter 调用 `messenger.messages.sendMessage(details)`。

> **实现前核对结论（2026-12-17，读自 TB 159 安装目录 `omni.ja` 内的 `chrome/messenger/content/messenger/schemas/messages.json` 与 `parent/ext-messages.js`）**
> - 签名：`messages.sendMessage(details: NewMessageDetails, options?: { mode?: "default" | "sendNow" | "sendLater" })`，权限 `messages.send`。不传 `mode` 时由 TB 自己判定：`Services.io.offline ? "sendLater" : "sendNow"`；Promise 在「已发出」或「已放入发件箱」时 resolve，发往出站服务器出错时 reject。
> - 返回值：`{ mode: "sendNow" | "sendLater", headerMessageId?: string, messages: MessageHeader[] }`（`headerMessageId` 仅实际发出时存在；`messages` 是 fcc 副本，数量取决于身份设置）。
> - 映射：`delivered = res.mode === "sendNow" ? "submitted" : "queued"`；`queued_to_outbox = res.mode === "sendLater"`；`message_id = res.headerMessageId`（缺失则省略字段）。
> - 正文字段形状：`body` = HTML 内容；`plainTextBody` = 纯文本内容；`isPlainText` 布尔（二者都给时优先 `plainTextBody`）；`deliveryFormat` 可不传，单给 `body` 且无格式时 `auto` 可能按纯文本发，所以显式设置：纯文本 → `{ plainTextBody: body, isPlainText: true }`；HTML → `{ body, isPlainText: false }`。
> - 地址：`to/cc/bcc` 为 `ComposeRecipientList`（字符串数组可用）；空地址列表不满足「至少一个收件人」校验，会在扩展侧/`sendMessage` 抛错。
> - 错误包装：TB 抛 `ExtensionError("messages.sendMessage failed: <原因>")`；扩展 adapter 用 `toWriteError` 同思路翻译，翻译不出走 `INTERNAL`。

### 3.2 `TOOL_DISABLED` 错误码

- 加入 `ERROR_CODES`（9 → 10），`retryable = false`。
- 形态：`{ "ok": false, "code": "TOOL_DISABLED", "message": "该工具已在 Thunderbird 选项页中被禁用", "retryable": false }`。

### 3.3 工具开关语义

- 工具清单（11）：读组 `search_messages` `get_message` `get_attachment` `list_folders` `search_addressbook`；写组 `create_draft` `move_message` `mark_read` `set_tags` `delete_message`；发送组 `send_message`。
- 每个会话的 `McpServer` 注册全部 11 个工具；**禁用时**：该工具的注册项从 `tools/list` 隐藏，且 handler 入口先检查当前快照，禁用时返回 `TOOL_DISABLED`（覆盖「客户端缓存旧列表后直接调用」的情况）。
  - SDK 1.32 核对结论：`RegisteredTool.disable()` 的调用错误返回的是纯文本 `"Tool X disabled"` 而非结构化 `TOOL_DISABLED`，所以不使用 `disable()`；改为工具一律保持 enabled，注册后用 `(mcp.server as any)._requestHandlers.get("tools/list")` 捕获原 handler 并覆盖为「原结果按快照过滤」。该私有字段依赖由 `tests/gating.test.ts`（真实 SDK + InMemoryTransport）兜底。
- 启用时：注册项恢复可见，并通知 `notifications/tools/list_changed`。
- 每个 MCP 会话对同一份宿主内存快照（只读视图）求值；快照变化时遍历活跃会话刷新。

## 4. 设置同步（扩展 ⇄ 宿主）

### 4.1 存储

- 扩展 `browser.storage.local` 键 `toolSwitches`：`{ "<toolName>": boolean }`（缺省字段按默认值补齐；未知的旧键忽略）。
- 默认值：10 个既有工具 `true`，`send_message` `false`。
- 读取函数：`getSwitches()` 返回补齐后的完整 11 项；写入函数：`setSwitch(name, bool)` / `setAll(bool)` / `resetDefaults()`。

### 4.2 native 帧协议增量

- 新 op `settings.get`（宿主 → 扩展，白名单加入 `ALLOWED_OPS`，超时 10s）：
  - 返回 `{ "tools": { "search_messages": true, ..., "send_message": false } }`（完整 11 项）。
- 新帧类型（扩展 → 宿主，单向通知）：

```jsonc
{ "t": "notify", "event": "settings.changed", "data": { "tools": { /* 完整 11 项 */ } } }
```

  - 扩展在选项页写入成功后立即发送该帧；宿主不得回包。
- `Frame` 联合类型增加该帧；`RpcClient.feed` 忽略非 `res` 帧；`main.ts` 的 stdin 读到 `notify` 时交给设置状态持有者。

### 4.3 宿主设置状态（`src/bridge/settings.ts`）

- 持有当前快照 `{ toolName: boolean }` 与加载状态。
- 启动/重连（收到 `hello`）后立即 `settings.get`；失败重试一次（间隔 1s），仍失败则记录日志并保持 fail-closed（快照为空 = 全部禁用）。
- 收到 `settings.changed` 且形态合法（11 个键、布尔值）才替换快照并广播刷新；形态非法则丢帧并记 warn。
- 快照变更触发回调（http/server 层注册），由其在所有活跃会话上应用差异并发送 `list_changed`。
- 宿主绝不写任何设置文件。

## 5. 扩展侧改动

### 5.1 manifest

- `permissions` 新增：`"storage"`（共 10 项：原 9 项 + storage）。
- **`messages.send` 不能放进 `permissions`**：TB 159 的 `messages.json` 把它声明为 `$extend: "OptionalOnlyPermission"`（只能放 `optional_permissions`，写进 `permissions` 会被 TB 忽略且不注入 `sendMessage` 方法，实测报 `messenger.messages.sendMessage is not a function`）。因此新增 `"optional_permissions": ["messages.send"]`。
- 发信授权流（选项页）：`send_message` 勾选时在用户手势里同步调用 `browser.permissions.request({permissions:["messages.send"]})`，用户允许后才写 `toolSwitches.send_message=true`；拒绝则回滚勾选并显示提示。「全部启用」被拒时其余 10 个工具启用、发信保持关闭（等价 `resetDefaults`）。取消勾选 / 全部停用 / 恢复默认调用 `browser.permissions.remove` 撤销权限。`background.js` 监听 `browser.permissions.onRemoved`（外部撤销时把开关置 false）并在启动时用 `permissions.contains` 对齐一次。扩展 adapter 在方法缺失时抛 `PERMISSION_DENIED`，提示去选项页勾选并允许。
- 新增 `options_ui`：`{ "page": "options.html", "open_in_tab": false }`。
- `version` 升到 `0.2.0`。
- description 更新（去掉「不含发信」）。
- 负向测试更新：权限断言 = 原 9 项 + `storage`（不含 `messages.send`），且断言 `optional_permissions` 为 `["messages.send"]`；仍**禁止** `compose.send`、`deletePermanently`。

### 5.2 新文件

- `extension/storage.js`：开关默认值常量 `TBM_DEFAULT_SWITCHES`、`TBM.TOOL_NAMES`（按读/写/发送分组）、`storageGetSwitches()`、`storageSetSwitch()`、`storageSetAll()`、`storageResetDefaults()`、`notifySettingsChanged()`。
- `extension/options.html` / `extension/options.js`：
  - 三组标题：读 / 写 / 发送；每行 checkbox + 工具名 + 一句中文说明；`send_message` 行额外提示「开启后 AI 可直接发出邮件」。
  - 三按钮：全部启用、全部停用、恢复默认。
  - 顶部只读状态行：`MCP 宿主：已连接（v<version>）` / `未连接（Thunderbird 未运行？）`，通过 `browser.runtime.sendMessage({type:"status"})` 向 background 获取。
  - 每次勾选立即写入 `storage.local` 并通知宿主（无需「保存」按钮）。
  - 不引用任何外部资源；无内联 `<script>`（CSP 安全）。
- `extension/adapters/messages.js` 新增 `messages.sendMessage` handler；`extension/rpc.js` 注册 `settings.get`。
- `extension/background.js`：监听 `storage.onChanged`（仅针对 `toolSwitches` 键）→ 向宿主发 `settings.changed`；实现 `runtime.onMessage` 的 `status` 查询（`{connected, version}`）。

## 6. 发送审计日志（宿主侧）

- `src/bridge/audit.ts`：`appendSendAudit(entry)`，写入 `~/.tbmail-mcp/send-audit.log`，5MB 轮转为 `send-audit.log.1`。
- 每条一行 JSON：`{ts, tool:"send_message", to, cc, bcc, subject, body_chars, ok, code?, delivered?}`。
- **不写正文、不写 token**；`subject` 全量记录（用户已确认）。
- 发送成功或失败都记（失败记 `ok:false` 与 `code`）。

## 7. 测试与验收

### 自动化

- 协议/白名单：`ALLOWED_OPS` 加入 `settings.get`、`messages.sendMessage`；扩展 handler 覆盖测试同步；`settings.changed` 帧编解码；非法 `notify` 形态被忽略。
- `src/bridge/settings.ts`：默认 fail-closed；`settings.get` 成功替换；重试；非法通知丢弃；变更回调。
- 工具层：`send_message` 入参校验（to 空数组拒绝、地址超 100 拒绝、默认 is_html=false）；返回映射 submitted/queued；审计条目字段且不含正文；`TOOL_DISABLED` 返回值（对每个工具都测禁用态）。
- 会话过滤：禁用工具不在 `tools/list`；启用后在列表；快照变化触发 `list_changed`（可基于内存 fake 或真实 SDK InMemoryTransport）；在飞调用不受切换影响。
- 扩展选项页：`options.js` 纯逻辑（读取默认/写入/全部/恢复）用假 `browser.storage` 测试或在 e2e 中覆盖。
- 负向测试更新：工具精确集合 = 11；权限清单 = 11 项；源码扫描仍禁 `compose.send`/`deletePermanently`；MCP 侧不出现任何设置类工具（断言工具集合里无 `get_settings`/`set_*`）。
- 既有 338 项测试全部保持通过（工具集合/权限断言类测试按新契约更新）。

### 真机验收

1. 重启 TB → 附加组件管理器 → 该扩展出现「选项」按钮；打开看到 11 个开关（10 开、`send_message` 关）与「已连接」状态行。
2. `tools/list` 为 10 个工具，无 `send_message`。
3. 选项页打开 `send_message` → 已连接客户端收到 `list_changed`，`tools/list` 变为 11 个。
4. 关闭 `search_messages` → 它从 `tools/list` 消失；对其直接调用返回 `TOOL_DISABLED`。
5. 发送一封测试邮件到自己的地址：返回 `delivered:"submitted"`；收件箱可见；`send-audit.log` 新增一条且无正文。
6. 离线模式下发送：返回 `delivered:"queued"`, `queued_to_outbox:true`，邮件出现在发件箱；上线后发出。
7. 全部停用 → `tools/list` 为空、客户端连接仍在；恢复默认 → 回到 10 开 1 关。
8. 关闭 TB 期间在选项页改开关（TB 内操作必然在运行时；重启 TB 后验证持久化）→ 重启后开关保持。

## 8. 明确不做（第一版）

- 发信附件、发件身份选择（`identity_id`）、抄送/密送以外的高级头、回复/转发线程。
- 频率限制、收件人白名单、发送前二次确认参数。
- 开关的组级独立状态、按会话区分开关。
- MCP 侧任何读取或修改开关/token 的能力。
- 选项页的连接详情、日志查看、卸载等管理功能。
