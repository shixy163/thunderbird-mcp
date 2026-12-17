# 让其它 MCP 客户端接入 Thunderbird 服务

本服务的主端点是 **streamable HTTP**（`http://127.0.0.1:8765/mcp` + Bearer），支持 HTTP 传输的客户端可以直连；
只支持 stdio 的客户端用项目自带的 stdio 入口 `dist/stdio.cjs`（见 §6），不需要第三方代理。

## 0. 两个不变量（先记住）

| 项 | 值 |
| --- | --- |
| 端点 | `http://127.0.0.1:8765/mcp` |
| 鉴权头 | `Authorization: Bearer <43字符token>` |
| token 位置 | `%USERPROFILE%\.tbmail-mcp\token`（**文件内容本身已含 `Bearer ` 前缀**，共 50 字符） |
| 前提 | **Thunderbird 必须正在运行**（服务随 TB 生命周期存在；TB 关掉则端口消失） |
| 网络 | 只监听 `127.0.0.1`，**其它机器连不上**（设计如此，邮件是敏感数据） |

> 不要把 token 直接粘进会提交到 git 的仓库配置里。下面凡涉及 token 的地方都给两种写法：
> 字面值（简单）/ 命令或环境变量（安全）。

## 1. pi（已实测）

```bash
pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \
  --header "Authorization=!cat C:/Users/<你>/.tbmail-mcp/token"
```

注意 `--header` 是 **`KEY=VALUE`**，不是 `KEY: VALUE`。

## 2. Claude Code（CLI）

```bash
claude mcp add --transport http thunderbird http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer <把 token 文件内容整行粘进这里>"
```

也可以先 `export TBMAIL_TOKEN="$(cat ~/.tbmail-mcp/token)"`，再用
`--header "Authorization: $TBMAIL_TOKEN"`。

## 3. 通用 JSON 客户端（Cursor / Cline / Roo / Windsurf 等）

绝大多数客户端读 `mcpServers` 这个键，HTTP 服务器用 `url` + `headers`：

```json
{
  "mcpServers": {
    "thunderbird": {
      "url": "http://127.0.0.1:8765/mcp",
      "headers": {
        "Authorization": "Bearer <43字符token>"
      }
    }
  }
}
```

差异点（按你的客户端版本核对）：

- **Cursor**：`~/.cursor/mcp.json`，上面形状直接可用。
- **Cline**：可能要求显式 `"type": "streamableHttp"`。
- **VS Code**（`.vscode/mcp.json`）：键名是 `servers` 而不是 `mcpServers`，且要 `"type": "http"`：

```json
{
  "servers": {
    "thunderbird": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## 4. Codex CLI

```bash
codex mcp add thunderbird --url http://127.0.0.1:8765/mcp \
  --bearer-token-env-var TBMAIL_BEARER
```

其中 `TBMAIL_BEARER` 是要含 `Bearer ` 前缀的完整头值：

```bash
export TBMAIL_BEARER="$(cat ~/.tbmail-mcp/token)"
```

若你的 Codex 版本不支持 `--url`，就在 `~/.codex/config.toml` 里手写（字段名以 `codex mcp --help` 为准）：

```toml
[mcp_servers.thunderbird]
url = "http://127.0.0.1:8765/mcp"
bearer_token_env_var = "TBMAIL_BEARER"
```

## 5. 只想 curl 验一下

```bash
TOKEN="$(cat ~/.tbmail-mcp/token)"
curl -s -H "Authorization: $TOKEN" http://127.0.0.1:8765/healthz
# → {"ok":true,"connected":true}

curl -s -X POST http://127.0.0.1:8765/mcp \
  -H "Authorization: $TOKEN" \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}' \
  -D - | head -20
# → 200 + 响应头里有 mcp-session-id
```

## 6. 只支持 stdio 的客户端（如 Claude Desktop）

本项目自带 stdio 入口 **`dist/stdio.cjs`**：`npm run pack` 时和 `bridge.cjs` 一起产出。
它是**独立进程里的纯转发器**——对客户端是 stdio MCP server，对远端是 streamable HTTP client：

```
客户端 --stdio--> dist/stdio.cjs --HTTP+Bearer--> 127.0.0.1:8765/mcp --> 宿主 --> TB
```

所以不需要第三方代理，配置里也不用写 token。

**Claude Desktop**（`%APPDATA%\Claude\claude_desktop_config.json`）：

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

- `args` 必须是 `dist/stdio.cjs` 的**绝对路径**（客户端不继承你的 shell cwd）。
- token 由入口自己读 `%USERPROFILE%\.tbmail-mcp\token`，**不要**写进客户端配置。
- 覆盖默认值：在 `env` 里给 `TBMAIL_BRIDGE_URL`（远端 URL）/ `TBMAIL_TOKEN_FILE`（token 文件路径）。
- **stdout 只有 JSON-RPC 帧**，日志/提示一律走 stderr；客户端把 stderr 隐藏了就先命令行自测：

```bash
npm run check          # 先确认宿主/扩展/token 都 OK
npm run stdio          # 直接跑源码版，手打 JSON-RPC 行（或直接用客户端连）
```

- 失败**立刻退出**并给出原因：
  - token 文件缺失/格式非法 → `token 不可用（PERMISSION_DENIED）… npm run check`
  - Thunderbird 没开 → `连不上远端 … Thunderbird 未运行？`
  - token 与宿主不一致 → `远端拒绝凭据（HTTP 401）…`
- 运行中远端断开（例如 TB 重启）：代理**不自杀**，本次 `tools/call` 返回 JSON-RPC error，
  下一次调用自动重连；写操作**不会被自动重试**（避免重复执行已生效的操作）。
- 只转发 `tools/list` 与 `tools/call`（本服务本来只提供工具，没有 resources/prompts）。

> 旧做法（仍可用，但不推荐）：用 `npx mcp-remote` 代理 HTTP 端点。缺点是 token 明文留在客户端配置、
> 首次启动要联网拉包。
>
> ```json
> {
>   "mcpServers": {
>     "thunderbird": {
>       "command": "npx",
>       "args": ["-y", "mcp-remote", "http://127.0.0.1:8765/mcp", "--allow-http", "--header", "Authorization: Bearer <43字符token>"]
>     }
>   }
> }
> ```
>
> `--allow-http` 是必需的（mcp-remote 默认只接受 https）。

## 7. 排障

| 现象 | 原因 / 处理 |
| --- | --- |
| 客户端显示 connected 但 0 个工具 | 大概率 token 错但服务活着：`curl /healthz` 能通、`tools/list` 401。重读 `~/.tbmail-mcp/token`（整行含 `Bearer `） |
| `ECONNREFUSED 127.0.0.1:8765` | Thunderbird 没开，或宿主没被拉起：开 TB → `npm run check` 看「扩展已连接」 |
| 今天能用，明天不能用 | TB 重启会换宿主进程（端口不变）；token 不会变。若 `npm run check` 显示 token 格式非法，说明文件被破坏，删掉后由宿主重建 |
| 想在另一台机器用 | 不支持（只绑回环）。真要远程必须自己加反向代理 + TLS + 更强的鉴权，属于架构成熟后再谈 |
| 工具返回 `THUNDERBIRD_NOT_CONNECTED` | TB 正在退出/扩展被禁用；重试或 `npm run check` |

## 8. 能力边界（对所有客户端一致）

- 11 个工具：读（`list_folders`/`search_messages`/`get_message`/`get_attachment`/`search_addressbook`）+ 写（`create_draft`/`move_message`/`mark_read`/`set_tags`/`delete_message`）+ 发送（`send_message`）
- **`send_message` 默认关闭**：需在 Thunderbird 扩展选项页手动勾选后才会出现在 `tools/list`；任何工具都不能修改开关。停用的工具调用时返回 `TOOL_DISABLED`（`retryable:false`）
- `delete_message` 走账户删除设置（通常进回收站，IMAP 设「立即删除」时不进）
- 邮件 `id` 的类型由 TB 决定（本机实测 **number**），工具返回什么就原样传回，不要自己 `String()` 转换
