# Thunderbird MCP 服务

让 AI 客户端（pi 等）**直接操作你本机的 Thunderbird 邮箱**：搜索、读信、取附件、查通讯录，以及建草稿、移动、标记已读、打标签、删除。

> **本服务不能发信。** 扩展不申请 `messages.send` / `compose.send` 权限，工具列表里没有 `send_message`；
> 唯一的写"信"能力是 `create_draft`（静默建草稿，发送必须你自己在 Thunderbird 里点）。
> 删除也永远不传 `deletePermanently`，走账户的删除设置（多数账户 = 进回收站，可恢复）。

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
│ · MCP server（10 个工具）        │ 帧协议 │      └─ messenger.* API      │
│ · HTTP 127.0.0.1:8765           │ stdin/ │         读信/草稿/移动/标签   │
│ · token 鉴权、文件日志           │ stdout │                              │
└─────────────────────────────────┘        └──────────────────────────────┘
```

关键点：**能力依附于 Thunderbird 的生命周期**。TB 启动 → 扩展 `connectNative` → TB 执行
`%APPDATA%\tbmail-mcp\tbmail-mcp.cmd` → 宿主启动并监听 8765；TB 退出 → 管道关闭 → 宿主自杀退出。
不常驻、不残留、不直读 mbox/数据库文件。

只支持 stdio 的客户端（Claude Desktop 等）不需要 `mcp-remote` 之类的第三方代理：
`npm run pack` 额外产出 `dist/stdio.cjs`，它是**独立进程里的纯转发器**
（对客户端是 stdio MCP server，对宿主是 streamable HTTP client），
仍然不影响上面这条生命周期规则——宿主退化时它会立刻报错退出。详见 [docs/mcp-clients.md](docs/mcp-clients.md) §6。

## 工具（10 个）

| 工具 | 读/写 | 作用 |
|---|---|---|
| `list_folders` | 读 | 列出所有账户及文件夹树（含未读数、总数） |
| `search_messages` | 读 | 按发件人/主题/正文/时间/文件夹/未读/附件/标签检索，返回摘要；支持 `offset` 翻页 |
| `get_message` | 读 | 单封正文（HTML 自动转纯文本）+ 附件清单（仅元信息） |
| `get_attachment` | 读（写盘） | 把附件存到 `~/Downloads/tbmail-mcp`，返回路径/字节数/sha256；同名不覆盖 |
| `search_addressbook` | 读 | 本地通讯录模糊搜索（不含 LDAP/CardDAV） |
| `create_draft` | 写 | 静默建草稿，**不发送、不弹窗** |
| `move_message` | 写 | 移动到指定文件夹（回包 `moved` 是**请求数**，TB 会静默跳过已在目标的邮件） |
| `mark_read` | 写 | 标记已读/未读（逐封更新，部分失败见 `failed`） |
| `set_tags` | 写 | **替换**标签（可用名称或 key），未知标签列在 `unknown_tags` |
| `delete_message` | 写 | 按账户删除设置删除（通常进回收站），`deleted` 同样是**请求数** |

返回统一为 `{ok:true, ...}` 或 `{ok:false, code, message, retryable?}`；
错误码：`THUNDERBIRD_NOT_CONNECTED`、`THUNDERBIRD_TIMEOUT`、`FOLDER_NOT_FOUND`、`MESSAGE_NOT_FOUND`、
`UNKNOWN_TAG`、`PERMISSION_DENIED`、`ATTACHMENT_TOO_LARGE`、`BAD_REQUEST`、`INTERNAL`。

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
pi mcp list        # 应显示 thunderbird connected，10 个工具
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
| `npm run xpi` | 只重打扩展包（改 `extension/` 后） |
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
