# Thunderbird 邮件 MCP 服务 —— 设计规格

- 日期：2026-11-12
- 状态：待用户复核
- 目标机器：本机 Windows（git-bash），Thunderbird 159.0 常开
- 仓库：`D:/Code/thunderbird_skill`

---

## 1. 目标与非目标

### 目标

1. 在 Thunderbird **启动后自动**对外提供一个 MCP 服务，AI 客户端可搜索、读取、归类邮件与通讯录。
2. 写操作第一版只做**草稿**（不直接发信），另加移动、标记已读、打标签、删除（进回收站）。
   *2026-12-17 更新：发信（`send_message`）与逐工具开关已由 `2026-12-17-tool-switches-and-send-design.md` 纳入。*
3. 安装一次后，日常零手工操作：开 TB → MCP 可用；关 TB → MCP 消失。
4. 全部实现可被脚本化验证（单测 + 契约测试 + 真机冒烟）。

### 非目标（YAGNI，明确排除）

- 不发信（`send_message` 第一版不暴露）。后续升级路径见 §10。
  *2026-12-17 起：`send_message` 已实现，默认禁用，经选项页开启（见 `2026-12-17-tool-switches-and-send-design.md`）。*
- 不做远程访问（只绑 `127.0.0.1`）。
- 不直读 `global-messages-db.sqlite` / mbox 文件，不写任何 Thunderbird 数据文件。
- 不做日历、OpenPGP 签名/加密、多账户切换 UI。
- 不做永久删除（不传 `deletePermanently`）。

---

## 2. 问题域（先建模，再动手）

### 存在者

| 存在者 | 本质 | 关键属性 / 不变量 |
|---|---|---|
| Thunderbird 进程 | 唯一持有邮箱状态的地方 | 关闭时无 API 可用；内存状态与磁盘不可混用 |
| MailExtension（扩展） | TB 内的 WebExtension | **无 socket server 能力**；只能调 `messenger.*`；生命周期随 TB |
| `messenger.*` API | 官方唯一的读写通道 | 直接操作 TB 内部状态，安全、无需关心 IMAP 细节 |
| native messaging 宿主 | TB 拉起的本地进程 | stdin/stdout 被管道路由占用；可监听 TCP；**由扩展拉起** |
| MCP 客户端（pi 等） | 消费工具的代理 | 需要 stdio 或 streamable HTTP 端点 |
| MCP 工具 | 对外的能力契约 | 入参/出参稳定；错误是结构化返回值 |
| 邮件 / 文件夹 / 联系人 | 业务对象 | 由 TB 提供稳定 id（`MessageId` / `MailFolderId`） |
| 本机其他进程 | 潜在窃听者 | 能访问 `127.0.0.1` → 必须鉴权 |

### 关系与约束

- `扩展 → messenger.*`：唯一合法的读写路径（**不得绕过**）。
- `扩展 → 宿主`：native messaging 管道，**消息 ≤1MB/帧**，帧内容为 UTF-8 JSON。
- `宿主 → MCP 客户端`：HTTP，须 Bearer 鉴权。
- 生命周期硬约束：宿主由扩展拉起 → **MCP 服务的在线必须晚于 TB 启动**；TB 退出即管道关闭，宿主须自杀退出，不得残留。

### 边界与假设

- 假设 1：本机存在 Node ≥ 20（实测 `v24.11.1`）。
- 假设 2：未签名扩展可通过 `xpinstall.signatures.required=false` 常驻 —— **未验证，是方案级风险，见 §9 与 §11 步骤 0**。
- 边界外：企业邮服务端策略、TB 账户配置、MCP 客户端自身的模型能力。

### 本质

用户要的不是"一个插件"，而是**"让 AI 拥有操作我真实邮箱的手"**，且这双手只能存在到邮箱存在为止。因此架构必须让"能力"依附于 TB 的生命周期，而不是另起一个常驻服务 —— 这正是 native messaging 而非独立守护进程的根本原因。

---

## 3. 已确认的决策（Decision Log）

| # | 决策 | 依据 |
|---|---|---|
| D1 | 需要读写（不止只读） | 用户明确 |
| D2 | 第一版**不暴露发信**，只做草稿（A 档），跑稳后再升到直发（C 档） | 发信不可撤销，是唯一真实事故面 |
| D3 | 本机自用，MCP 只绑 `127.0.0.1` | 用户明确；邮件是敏感数据 |
| D4 | TB 常开，因此不做"离线降级读"支线 | 用户明确 |
| D5 | 走 **native messaging**，由扩展拉起宿主 | 唯一能实现"TB 启动即自动可用"的机制（WebExtension 不能监听端口） |
| D6 | 传输用 **streamable HTTP**（不是 stdio） | 宿主的 stdio 已被 native 通道占用；已核对 pi 文档支持 HTTP + headers |
| D7 | 端口**固定 8765** | `mcp.json` 一次写好；避免靠 `!command` 取动态端口的脆弱做法 |
| D8 | 桥代码用 TypeScript + 官方 `@modelcontextprotocol/sdk`，esbuild 打成单文件；扩展侧纯 JS 无构建 | 扩展打包越简单越好，桥需要类型与 schema 校验 |
| D9 | 扩展用 **Manifest V2 + persistent background** | 需要长连接不被打断；MV3 的 service worker 会被回收，断连风险高 |
| D10 | 不直读 TB 数据文件，所有操作经 `messenger.*` | 避免 WAL / 索引 / 内存状态不一致导致数据损坏 |

---

## 4. 架构

```
Thunderbird 159（常开）
 └─ 扩展 tbmail-mcp@local（MV2, persistent background）
      │  runtime.connectNative("local.tbmail.mcp")
      │  JSON 帧双向（≤1MB；附件分块 256KB）
      ▼
    宿主进程 bridge（Node，由 TB 拉起；stdio 已被 native 通道占用）
      ├─ RPC 服务端：请求路由 / 超时 / 重试
      ├─ 业务适配：HTML→纯文本、附件落盘、分页聚合
      └─ HTTP MCP：http://127.0.0.1:8765/mcp  （Streamable HTTP + Bearer）
              ▲
        pi / 其他 MCP 客户端（mcp.json: url + Authorization）
```

### 进程生命周期

1. TB 启动 → 扩展 background 加载 → `connectNative()`。
2. 宿主启动 → 生成/读取 token → 监听 8765 → 向扩展发 `hello`。
3. TB 退出 → 管道 EOF → 宿主收到 `disconnect`/EOF → 关闭 HTTP 监听 → 退出。
4. 宿主异常退出 → 扩展按 1s/2s/5s/10s 退避重连，最长 10s 间隔；`ping/pong` 心跳 15s，连续 2 次失败重连。
5. MCP 客户端在宿主重启时会断连 → 依赖客户端下次调用重连（pi 行为已确认：断连后下次调用重连）。

---

## 5. 组件与接口

| 组件 | 路径 | 职责 | 依赖 |
|---|---|---|---|
| 扩展 | `extension/` | 连接管理、RPC 分发、`messenger.*` 适配（薄层） | TB WebExtension API |
| 桥宿主 | `bridge/` | 帧编解码、路由与超时、MCP 工具定义、正文/附件处理、日志 | Node 20+、MCP SDK、zod |
| 安装器 | `scripts/` | 写注册表 native 清单、生成 token、装 xpi、输出 `mcp.json` 片段 | Node |
| 文档 | `docs/` | 安装、排障、工具说明 | — |

### 5.1 扩展侧模块

- `background.js`：连接与重连、心跳、RPC dispatch 表、错误归一化。
- `adapters/messages.js`：`query/getFull/listAttachments/getAttachmentFile/update/move/delete/saveMessage`
- `adapters/folders.js`：`accounts.list` 转文件夹树、名称/id 解析（用户给的是"收件箱"，工具入参可接受路径或 id）
- `adapters/contacts.js`：`contacts.quickSearch` / `contacts.get`
- 要求：adapter 内**只做 API 映射**，不做业务判断（例如"标签是否合法"由桥侧校验，adapter 只负责调用）。

### 5.2 manifest 权限（已从 schema 核对存在）

```json
"permissions": [
  "messagesRead", "messagesUpdate", "messagesMove", "messagesDelete",
  "messagesTags", "messages.save", "accountsRead", "addressBooks", "nativeMessaging"
]
```

- `messages.save` 是 `messages.saveMessage` 所需权限（**不**申请 `messages.send`）。
  *2026-12-17 起：manifest 新增 `messages.send` 与 `storage` 权限，见 `2026-12-17-tool-switches-and-send-design.md`。*
- 已核对：`messages.saveMessage` = 静默存草稿，不弹撰写窗口；`messages.sendMessage` = 静默发信（v1 不申请权限，从机制上禁止发信）。

### 5.3 native 清单与注册

- 宿主清单文件：`%APPDATA%\tbmail-mcp\local.tbmail.mcp.json`
  ```json
  {
    "name": "local.tbmail.mcp",
    "description": "Thunderbird MCP bridge",
    "path": "C:\\Users\\<user>\\AppData\\Roaming\\tbmail-mcp\\tbmail-mcp.exe",
    "type": "stdio",
    "allowed_extensions": ["tbmail-mcp@local"]
  }
  ```
- **Windows 可执行文件形态需在步骤 0 验证**：`path` 必须是可被 `CreateProcess` 直接执行的文件；`.cmd`/`.bat` 包装是否被 TB 接受**不确定**。因此优先级：① 打包成 `.exe`（Node SEA / `pkg`）→ ② `node.exe` + 参数不可行（`path` 不含参数）→ 所以若 `.cmd` 不被接受，必须走 `.exe` 打包。
- 注册表：`HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp` 默认值 = 上述清单绝对路径。
- `name` 必须匹配 `^\w+(\.\w+)*$`；`allowed_extensions` 用固定扩展 id `tbmail-mcp@local`（写在 manifest 的 `browser_specific_settings.gecko.id`，临时加载时 id 不变）。

---

## 6. MCP 工具契约

命名一律 snake_case，入参出参如下（`folder` 参数接受文件夹 id 或路径字符串，如 `收件箱/客户`）。

### 读

| 工具 | 入参 | 出参（要点） |
|---|---|---|
| `search_messages` | `author?`, `subject?`, `body?`, `full_text?`, `from_date?`, `to_date?`, `folder?`, `unread?`, `has_attachment?`, `tags?`, `limit`(默认 20，上限 100), `offset?` | `{ok, total_estimate?, messages: [{id, subject, author, date, folder_id, folder_path, read, flagged, tags, size, has_attachments}]}`<br>*2026-11-13 按真机实测回填：`messages[].id` 的类型**由 Thunderbird 决定**（本机实测为 number，不是 string）。* |
| `get_message` | `id`（`string \| number`，原样透传）, `max_body_chars`(默认 20000) | `{ok, id, subject, author, recipients[], cc[], date, folder_path, body_text, body_truncated, attachments: [{name, size, content_type, part_name}]}`<br>*2026-11-13 按真机实测回填：`id` 入参接受 string/number 且**原样透传**（不 `String()`/`Number()` 转换），回包 id 与 TB 同类型。* |
| `get_attachment` | `id`, `part_name`, `save_dir?`(默认 `~/Downloads/tbmail-mcp`) | `{ok, saved_path, size, sha256}` |
| `list_folders` | `account?` | `{ok, accounts: [{id, name, folders: [{id, name, path, type, unread, total}]}]}` |
| `search_addressbook` | `query`, `limit`(默认 10) | `{ok, contacts: [{id, display_name, emails[], organization?, phone?}]}` |

### 写（v1 全部可撤销或可回收）

| 工具 | 入参 | 出参 | 底层 |
|---|---|---|---|
| `create_draft` | `to[]?`, `cc[]?`, `bcc[]?`, `subject`, `body_text`, `body_html?`, `is_plain_text?`(默认 true) | `{ok, mode, saved, message_id, draft_folder_path, messages[]?, note?}` — `message_id`/`draft_folder_path` 可能为 `null`（IMAP 常见：草稿已 APPEND，分类晚于调用），此时**必带 `note`** 指向默认账户草稿箱<br>*2026-11-13 按真机实测回填：新增 `message_id`/`note`；位置字段为 null 时不编路径。* | `messages.saveMessage({mode:"draft"})`（**不弹窗**） |
| `move_message` | `ids[]`(≤100), `to_folder` | `{ok, requested, moved, folder_path}` — `requested`/`moved` **都是请求数**（TB 对已在目标文件夹的邮件静默跳过，无批量回执）<br>*2026-11-13 按真机实测回填：改为回 `requested`/`folder_path`。* | `messages.move` |
| `mark_read` | `ids[]`(≤100), `read: boolean` | `{ok, updated: n, partial?, failed[]?}` — `updated` 是**实际成功数**；逐封调用，部分失败时 `ok` 仍为 true，`failed[]` 里是未成功的 id/code/message<br>*2026-11-13 按真机实测回填：`updated` 改回实际成功数并带 `partial`/`failed[]`。* | `messages.update({read})` |
| `set_tags` | `ids[]`(≤100), `tags[]` | `{ok, updated: n, applied_tags[], unknown_tags[], partial?, failed[]?}` — `updated` 是**实际成功数**；`applied_tags` 是名字→tag key 解析后的实际值<br>*2026-11-13 按真机实测回填：新增 `applied_tags`/`partial`/`failed[]`，`updated` 为实际成功数。* | `messages.update({tags})`，先 `messages.tags.list` 校验 |
| `delete_message` | `ids[]`(≤100) | `{ok, requested, deleted, deletion:"account_default", note?}` — `requested`/`deleted` **都是请求数**；**不是** `moved_to_trash:true`：不传 options 时走账户删除设置，IMAP「立即删除」不进回收站<br>*2026-11-13 按真机实测回填：`moved_to_trash` 删除，改 `deletion:"account_default"` + `note`。* | `messages.delete`（不传 options/`deletePermanently`） |

**明确不存在**：`send_message`（*2026-12-17 起存在，但默认禁用，见 `2026-12-17-tool-switches-and-send-design.md`*）、`delete_permanently`、任何写文件到 TB 目录的工具。验收时断言 `tools/list` 中不出现。

### 6.1 已核对后**主动删掉**的两项（避免设计里藏假 API）

| 曾设想 | 为什么不能做 |
|---|---|
| `create_draft.in_reply_to_id`（写 `In-Reply-To`/`References` 形成线程） | `NewMessageDetails.customHeaders` 要求头名**必须以 `X-` 开头**（schema 明文限制），`In-Reply-To` 不是 `X-` 头 → 走不通。唯一替代是 `compose.beginReply(messageId)`（会**弹出撰写窗口**）+ `compose.saveMessage(tabId)` + 关闭标签页，需要 `compose` 权限与标签页生命周期处理 → 移入 v2 的 `create_reply_draft` |
| `create_draft.attach_paths[]`（AI 生成的报告直接作为草稿附件） | 附件需构造 `File` 对象（`compose.FileAttachment.file`），意味着「桥读本地文件 → base64 → 分块过 256KB 帧 → 扩展组装 `Uint8Array` → `new File()`」。v1 收益不抵复杂度 → 移入 v2 |

### 统一错误契约

所有工具返回结构化结果，失败形态：

```json
{ "ok": false, "code": "THUNDERBIRD_NOT_CONNECTED", "message": "Thunderbird 未运行或扩展未加载", "retryable": true }
```

错误码集合：`THUNDERBIRD_NOT_CONNECTED`、`THUNDERBIRD_TIMEOUT`、`FOLDER_NOT_FOUND`、`MESSAGE_NOT_FOUND`、`UNKNOWN_TAG`、`PERMISSION_DENIED`、`ATTACHMENT_TOO_LARGE`、`BAD_REQUEST`、`INTERNAL`。
不抛未捕获异常到 MCP 层（协议错误只用于协议本身问题）。

---

## 7. 帧协议（桥 ⇄ 扩展）

native messaging 每帧 = 4 字节小端长度 + UTF-8 JSON。

```jsonc
// 扩展 → 宿主 与 宿主 → 扩展 同构
{ "t": "req", "id": "u-1", "op": "messages.query", "args": { } }
{ "t": "res", "id": "u-1", "ok": true, "data": { } }
{ "t": "res", "id": "u-1", "ok": false, "code": "MESSAGE_NOT_FOUND", "message": "..." }
{ "t": "ping" } / { "t": "pong" }
{ "t": "hello", "version": 1, "extensionVersion": "0.1.0" }
```

- 单帧上限 900KB（留 100KB 余量给 1MB 限制）。
- 附件传输：`{t:"req", op:"attachment.chunk", args:{messageId, partName, offset, length}}` 循环，单块 256KB，桥侧拼接后校验 sha256。
- 超时：普通 op 10s，附件块 20s，`get_message` 30s。超时返回 `THUNDERBIRD_TIMEOUT`。
- op 命名 = `messenger.*` 的命名空间 + 方法名，桥侧有显式白名单（**只放行 §6 用到的 op**），防止将来误开任意 API。

---

## 8. 安全

| 面 | 措施 |
|---|---|
| 网络暴露 | 只绑 `127.0.0.1:8765`；不监听 `0.0.0.0` |
| 鉴权 | Bearer token，32 字节随机（base64url），存 `%APPDATA%\tbmail-mcp\token`，仅当前用户可读；缺失/不匹配 → 401 且不泄露细节 |
| 能力最小化 | 不申请 `messages.send`/`compose.send` 权限；删除只进回收站；op 白名单 |
| 路径安全 | `get_attachment.save_dir` 与 `create_draft.attach_paths` 解析后必须落在允许根（默认 `~/Downloads/tbmail-mcp`、`~/Documents`）内，拒绝 `..` 穿越 |
| 日志 | `%APPDATA%\tbmail-mcp\bridge.log`，5MB 轮转；只记时间/op/id/耗时/结果码，**不记邮件正文、不记 token** |
| 输入校验 | 所有工具入参经 zod 校验；`ids[]` 上限 100；`limit` 上限 100 |

---

## 9. 风险与退路

| # | 风险 | 影响 | 处置 |
|---|---|---|---|
| R1 | 未签名扩展在 TB 159 无法常驻（`xpinstall.signatures.required=false` 无效） | **方案级**：无法自动提供 MCP | 步骤 0 先验证。退路 A：AMO 未 listed 自动签名（需账号+联网）；退路 B：自签 xpi；退路 C：改为常驻服务 + 扩展作 WS 客户端（牺牲"TB 启动即起"的字面语义） |
| R2 | native messaging 1MB/帧上限 | 大附件失败 | 分块传输（256KB），并设单附件上限 50MB，超出返回 `ATTACHMENT_TOO_LARGE` |
| R3 | 宿主随 TB 重启而重启，MCP 客户端断连 | 调用瞬时失败 | 错误可重试 + 依赖客户端重连；文档写明 |
| R4 | `messages.query` 的 `body`/`fullText` 依赖 gloda 索引，未索引邮件可能搜不到 | 搜索遗漏 | 出参带 `total_estimate` 与实际数；文档提示"索引未完成时可用 `subject`/`author` 精确匹配"；不承诺全文覆盖 |
| R5 | IMAP 大邮箱摘要同步慢，`getFull` 需拉取正文 | 超时 | 30s 超时 + 明确错误提示"邮件正文需从服务器拉取，请稍后重试" |
| R6 | TB 未来版本对 MV2 的兼容 | 扩展失效 | 扩展侧保持薄，必要时迁 MV3 + `nativeMessaging` 保活（alarms 心跳） |
| R7 | Windows 下 native host 的 `path` 只接受可直接执行的文件，`.cmd` 包装可能被拒 | 宿主拉不起来 | 步骤 0 同时验证；不行则用 Node SEA/`pkg` 打成单文件 `.exe`（Node 24 自带 SEA，无需额外依赖） |
| R8 | 端口 8765 被占用 / 宿主残留占端口 | MCP 起不来 | 启动失败立即退出并写日志；安装器提供 `--check` 子命令体检 |

---

## 10. 后续升级到 C 档（直发）的路径

*2026-12-17：已实现，最终方案与原始草案不同（默认开关改由扩展选项页控制、审计记 subject 不记正文、审计日志在 `~/.tbmail-mcp/send-audit.log`），以 `2026-12-17-tool-switches-and-send-design.md` 为准。*

---

## 11. 实施步骤（步骤 0 是风险闸门，未通过不写业务代码）

| 步骤 | 内容 | 完成判据 |
|---|---|---|
| 0 | 最小可行验证：30 行扩展（仅 `nativeMessaging` + ping）+ 注册表清单 + 最小宿主回 `pong` | ① TB 重启后扩展仍在且自动连接 ② 收到 `pong`。任一失败 → 停止并选 §9 R1 退路 |
| 1 | 桥骨架：帧编解码、op 白名单、超时、MCP HTTP server、token、日志、`list_folders` 一个真工具打通 | `curl` 列工具成功；`list_folders` 返回真实账户/文件夹 |
| 2 | 读能力：`search_messages`、`get_message`、`get_attachment`、`search_addressbook` | 各工具对真实邮箱跑通，含附件落盘 sha256 一致性 |
| 3 | 写能力：`create_draft`、`move_message`、`mark_read`、`set_tags`、`delete_message` | 草稿箱肉眼可见；移动/标记/删除结果在 TB 界面核实 |
| 4 | 安装器 + pi 配置 + 文档 | `scripts/install.ps1`（或 `.cmd`）一次装完；`pi mcp list` 显示 connected |
| 5 | 真机验收 | 见 §12 |

---

## 12. 测试与验收

### 自动化测试

- 单测（`node:test`）：帧编解码（含分片边界、非法帧、超长帧）、错误映射、zod schema、路径安全校验、tag 校验。
- 契约测试：以 stdio 管道注入"假扩展"回包，驱动桥的 native 端，断言每个 MCP 工具的入参→op→出参映射，以及超时/断连行为。
- 负向测试：`THUNDERBIRD_NOT_CONNECTED`、未知 op 被白名单拒绝、`..` 路径被拒、401。

### 真机验收（用户参与）

1. 重启 TB → `pi mcp list` 中服务为 connected（无需手工启进程）。
2. `search_messages` 命中一封真实邮件，`get_message` 返回正文与附件清单。
3. `get_attachment` 落盘文件大小与 sha256 与 TB 中一致。
4. `create_draft` 后草稿出现在草稿箱，收件人/主题/正文正确。
5. `move_message` / `mark_read` / `set_tags` / `delete_message` 效果在 TB 界面可见；删除按账户删除设置处理（多数账户进回收站，IMAP「立即删除」不进）。
6. 断言 `tools/list` **不含** `send_message`。
7. 关 TB → 调用工具返回 `THUNDERBIRD_NOT_CONNECTED`；重开 TB → 恢复可用。

---

## 13. 未决项

- U1：安装器用 PowerShell 还是 Node 脚本（倾向 Node，跨后续扩展成本低）。
- U2：v2 的 `create_reply_draft` 是否接受"弹出撰写窗口再自动保存"这个副作用（技术上必然弹窗）→ 需用户确认可否接受。
- U3：是否保留 `list_inline_text_parts`（schema 中存在）用于纯文本抽取的兼容路径 → 第一版不用。
- U4：v2 的草稿附件上传（分块 + `new File()` 组装）单附件上限定多少（暂定 20MB）。
- U5：端口 8765 被占用时的行为（报错退出 vs 顺延端口并写入 state 文件）→ 第一版报错退出并在日志给出占用提示。
