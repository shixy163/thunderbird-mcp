# Thunderbird MCP 服务

让 AI 客户端（pi 等）**直接操作你本机的 Thunderbird 邮箱**：搜索、读信、取附件、查通讯录，以及建草稿、移动、标记已读、打标签、删除，和直接发信。

> **发信默认关闭。** `send_message` 工具默认不注册（`tools/list` 只有 10 个工具）；
> 只有你在 Thunderbird「附加组件和主题 → Thunderbird MCP Bridge → 选项」里**手动勾选**「发送邮件」并
> 在弹出的权限确认中选择允许后（`messages.send` 是可选权限，TB 不允许写进 manifest 预授予），
> 宿主才会在 1 秒内把它加入工具列表（并向已连上的客户端发 `list_changed`）。
> 扩展**没有任何让 AI 改开关的工具**，也不提供任何 `setting/toggle/switch/enable/disable` 类工具，
> 所以 AI 不能给自己解锁发信能力。发信走 `messages.sendMessage`（不申请 `compose.send`）。
> 删除也永远不传 `deletePermanently`，走账户的删除设置（多数账户 = 进回收站，可恢复）。
>
> 其它 10 个工具也可以在选项页逐个停用；停用后模型看不到也调不到（调用会返回 `TOOL_DISABLED`）。

## 架构

```
┌────────────────────────┐
│ MCP 客户端（pi / 其它）│
└───────────┬────────────┘
            │  streamable HTTP + Bearer token
            │  http://127.0.0.1:8765/mcp
┌───────────▼────────────────────┐        ┌──────────────────────────────┐
│ 宿主进程 dist/bridge.cjs (node) │◄──────►│ Thunderbird 159              │
│ 由 Thunderbird 通过 .cmd 拉起    │ native │  └─ 扩展 tbmail-mcp@local    │
│ · MCP server（按开关 1–11 个工具）│ 帧协议 │      └─ messenger.* API      │
│ · HTTP 127.0.0.1:8765           │ stdin/ │         读信/草稿/移动/标签   │
│ · token 鉴权、文件日志           │ stdout │         发信 + 选项页开关     │
└─────────────────────────────────┘        └──────────────────────────────┘
```

关键点：**能力依附于 Thunderbird 的生命周期**。TB 启动 → 扩展 `connectNative` → TB 执行
`%APPDATA%\tbmail-mcp\tbmail-mcp.cmd` → 宿主启动并监听 8765；TB 退出 → 管道关闭 → 宿主自杀退出。
不常驻、不残留、不直读 mbox/数据库文件。

只支持 stdio 的客户端（Claude Desktop 等）不需要 `mcp-remote` 之类的第三方代理：
`npm run pack` 额外产出 `dist/stdio.cjs`，它是**独立进程里的纯转发器**
（对客户端是 stdio MCP server，对宿主是 streamable HTTP client），
仍然不影响上面这条生命周期规则——宿主退化时它会立刻报错退出。详见 [docs/mcp-clients.md](docs/mcp-clients.md) §6。

## 工具（11 个，可在选项页逐个开关）

| 工具 | 读/写 | 默认 | 作用 |
|---|---|---|---|
| `list_folders` | 读 | 开 | 列出所有账户及文件夹树（含未读数、总数） |
| `search_messages` | 读 | 开 | 按发件人/主题/正文/时间/文件夹/未读/附件/标签检索，返回摘要；支持 `offset` 翻页 |
| `get_message` | 读 | 开 | 单封正文（HTML 自动转纯文本）+ 附件清单（仅元信息） |
| `get_attachment` | 读（写盘） | 开 | 把附件存到 `~/Downloads/tbmail-mcp`，返回路径/字节数/sha256；同名不覆盖 |
| `search_addressbook` | 读 | 开 | 本地通讯录模糊搜索（不含 LDAP/CardDAV） |
| `create_draft` | 写 | 开 | 静默建草稿，**不发送、不弹窗** |
| `move_message` | 写 | 开 | 移动到指定文件夹（回包 `moved` 是**请求数**，TB 会静默跳过已在目标的邮件） |
| `mark_read` | 写 | 开 | 标记已读/未读（逐封更新，部分失败见 `failed`） |
| `set_tags` | 写 | 开 | **替换**标签（可用名称或 key），未知标签列在 `unknown_tags` |
| `delete_message` | 写 | 开 | 按账户删除设置删除（通常进回收站），`deleted` 同样是**请求数** |
| `send_message` | 写（发送） | **关** | 直接发出邮件，不弹撰写窗、不经过草稿箱；成功只表示「已提交发送」，不保证对方收到 |

返回统一为 `{ok:true, ...}` 或 `{ok:false, code, message, retryable?}`；
错误码：`THUNDERBIRD_NOT_CONNECTED`、`THUNDERBIRD_TIMEOUT`、`FOLDER_NOT_FOUND`、`MESSAGE_NOT_FOUND`、
`UNKNOWN_TAG`、`PERMISSION_DENIED`、`ATTACHMENT_TOO_LARGE`、`BAD_REQUEST`、`TOOL_DISABLED`、`INTERNAL`。

### 发信语义（`send_message`）

- 参数：`to`（必填，数组）、`cc` / `bcc`（可选）、`subject`、`body`（必须字符串）、`is_html`（默认 `false`）。收件人总数上限 100。
- 返回：`{ok:true, delivered:"submitted"|"queued", queued_to_outbox:boolean, message_id?}`。
  - `submitted` = 已交给 SMTP 流程；`queued` = Thunderbird 当前离线，信进了发件箱，上线后自动发。
  - **两者都不代表对方已收到**（退信本服务看不到）。
- 每次成功/失败尝试都会追加一行审计到 `~/.tbmail-mcp/send-audit.log`（时间、收件人数、主题（压缩换行）、正文字符数、结果）；**不记正文内容**。
- 换行会被写入主题、`body` 不是字符串等非法输入直接返回 `BAD_REQUEST`，不发半截。

### 工具开关（选项页）

- 入口：Thunderbird「附加组件和主题」→ Thunderbird MCP Bridge → **选项**（`extension/options.html`，纯静态页，无需保存，勾选即生效）。
- 页面顶部显示 `MCP 宿主：已连接（v0.1.0）` / `未连接（Thunderbird 未运行？）`；提供「全部启用 / 全部停用 / 恢复默认（10 开 1 关）」三个按钮。
- 状态唯一真相在扩展 `browser.storage.local` 的 `toolSwitches`；选项页 ↔ background ↔ 宿主三方同步（写库触发的 storage 事件广播 + 宿主监听 `settings.changed` 后向客户端发 `tools/list_changed`）。
- 开关**只影响之后的新调用**：正在执行的那次让它跑完。
- 宿主对尚未收到开关状态的客户端采取 fail-closed：除 `send_message` 外只暴露其余 10 个工具；开关未就绪期间拒绝任何调用。

> **邮件 `id` 的类型**：具体类型由 Thunderbird 决定，不由本桥决定（本机 TB 159 实测是 **number**，
> 也有账户/版本给字符串）。请把工具返回的 `messages[].id` **原样**传回
> （`get_message` / `get_attachment` / `mark_read` / `set_tags` / `move_message` / `delete_message`），
> 不要自行做 `String()` / `Number()` 转换——转过的 id 可能让 Thunderbird 报「邮件不存在」。

## 安装（三步）

前置：**Node ≥ 24**（推荐；Node 22.6–23.5 需 `--experimental-strip-types`，`package.json` 里的 npm script 已带上该参数），
Windows + Thunderbird 159。

```bash
npm install                        # 依赖
npm run pack                       # 1) 产出 dist/bridge.cjs + dist/tbmail-mcp.xpi
npm run install-bridge             # 2) 写 %APPDATA% 清单/启动器、HKCU 注册表、生成 token
```

3. 装扩展并重启 Thunderbird（**推荐 A，已实测**）：
   - **A. 侧载**：`node scripts/install.mjs --sideload` → 完全退出并重启 Thunderbird
   - **B. 从文件安装（xpi）**：附加组件和主题 → 齿轮 → **从文件安装附加组件** → `dist/tbmail-mcp.xpi` → 重启 Thunderbird
   - 重启后若扩展显示「已禁用」，到附加组件页点一次 **启用**（侧载会被 `autoDisableScopes` 自动禁用）
   → `npm run check`

`npm run check` 全绿即就绪。健康态输出样例（首次安装 + TB 已重启）：

```
OK   token 文件存在且格式合法                — C:\Users\me\.tbmail-mcp\token（43 字符）
OK   注册表项指向正确清单                    — C:\Users\me\AppData\Roaming\tbmail-mcp\local.tbmail.mcp.json
OK   native 清单存在且可解析                 — C:\Users\me\AppData\Roaming\tbmail-mcp\local.tbmail.mcp.json
OK   allowed_extensions 含 tbmail-mcp@local  — tbmail-mcp@local
OK   清单 path 指向存在的启动器              — C:\Users\me\AppData\Roaming\tbmail-mcp\tbmail-mcp.cmd
OK   启动器的 node 可执行存在                — D:\Program Files\nodejs\node.exe
OK   启动器的 bundle 存在                    — D:\Code\thunderbird_skill\dist\bridge.cjs
OK   MCP 端口 8765 可连                      — http://127.0.0.1:8765/healthz
OK   扩展已连接（/healthz connected）        — connected=true
OK   扩展已注册且启用                        — v0.1.0「Thunderbird MCP Bridge」已激活，侧载目录存在
OK   扩展版本与仓库一致                      — v0.1.0

合计 11 项：11 OK / 0 FAIL
链路完整：MCP 客户端可以连 http://127.0.0.1:8765/mcp
```

> 任一 FAIL ⇒ 退出码 1，末尾会给出「下一步建议」。逐项含义见 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 接到 pi

```bash
pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \
  --header "Authorization=!cat C:/Users/<你>/.tbmail-mcp/token"
pi mcp list        # 应显示 thunderbird connected，11 个工具（send_message 默认关，所以实际暴露 10 个）
```

token 文件内容已含 `Bearer ` 前缀，所以整个文件就是 `Authorization` 的值。
`!command` 形式在 cmd.exe 下换成 `!type C:\Users\<你>\.tbmail-mcp\token`。
更细的配置（含 `mcp.json` 直接写法、token 轮换）见 [docs/install.md](docs/install.md)。

## 接到只支持 stdio 的客户端（Claude Desktop 等）

`npm run pack` 会同时产出 `dist/stdio.cjs`（纯转发器，不用装第三方代理，token 也不落客户端配置）：

```json
{
  "mcpServers": {
    "thunderbird": {
      "command": "node",
      "args": ["D:\\Code\\thunderbird_skill\\dist\\stdio.cjs"]
    }
  }
}
```

绝对路径、日志只走 stderr、失败立刻退出并给原因——细节与排障见
[docs/mcp-clients.md](docs/mcp-clients.md) §6。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run pack` | 打包 `dist/bridge.mjs` + `dist/bridge.cjs` + `dist/stdio.cjs` + `dist/tbmail-mcp.xpi` |
| `npm run stdio` | 跑 stdio 入口源码版（给只支持 stdio 的客户端用，也可手动调试） |
| `npm run xpi` | 只重打扩展包（改 `extension/` 后；`extension/` 含 `options.html/js/css` 与 `storage.js`） |
| `npm run install-bridge` | 安装/重装宿主（写注册表；可加 `--sideload`、`--dry-run`） |
| `npm run check` | 全链路体检，逐项 OK/FAIL |
| `npm run uninstall-bridge -- --dry-run` | 列出卸载会删什么（`--purge` 连 token/日志一起删；注册表值不属于本安装时默认不删，`--force` 才删） |
| `npm test` | 单元/契约测试 |
| `npm run typecheck` | `tsc --noEmit` |

## 边界与约束

- 只监听 `127.0.0.1`；`/mcp` 必须带 Bearer，`/healthz` 是唯一无鉴权端点（只返回 `{ok, connected}`）。
- 日志 `~/.tbmail-mcp/bridge.log`（5MB 轮转）：只记连接状态与 op 名，**不记邮件正文、不记 token**。
- 只在 Windows 上安装（native messaging 走 HKCU 注册表 + `%APPDATA%` 布局）。
- 宿主入口是 `.cmd`（内含 `process.execPath` 与绝对路径），所以**仓库搬家或重装 node 后要重跑 `npm run pack` + `npm run install-bridge`**。

## 文档

- [docs/install.md](docs/install.md) —— 安装/升级/卸载、token、pi 配置细节
- [docs/mcp-clients.md](docs/mcp-clients.md) —— **其它 MCP 客户端接进来**（Claude Code / Cursor / Cline / Codex / VS Code，以及只支持 stdio 的 Claude Desktop 怎么代理）
- [docs/acceptance-2026-11-13.md](docs/acceptance-2026-11-13.md) —— 真机验收记录（8/8）与已知限制
- [docs/troubleshooting.md](docs/troubleshooting.md) —— 逐项排查（未连接、401、端口占用、扩展被禁用）
- [docs/spike-0-results.md](docs/spike-0-results.md) —— 方案闸门实测记录（签名、native 管道、`.cmd` 路径、SEA 退路）
