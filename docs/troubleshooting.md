# 排障手册

先跑一次体检，它会告诉你链路断在哪一环：

```bash
npm run check
```

```
OK   token 文件存在且格式合法
OK   注册表项指向正确清单
...
FAIL 扩展已连接（/healthz connected）  — connected=false
```

任一 FAIL ⇒ 退出码 1，末尾打印「下一步建议」。下面按症状分节，每节都对应 `check.mjs` 的某一项。

---

## 1. 工具全部返回 `THUNDERBIRD_NOT_CONNECTED`

含义：MCP 客户端连上了宿主，但宿主与 Thunderbird 的 native 管道没通（或宿主根本没起来）。
按顺序查这 4 点，**不要跳步**（每一环都可能是断点，且症状完全一样）：

### ① Thunderbird 是否在运行

宿主是 TB 的子进程，TB 关了 MCP 服务就不存在。

```bash
tasklist /FI "IMAGENAME eq thunderbird.exe" /NH
```

没有输出（或提示 No tasks）⇒ 启动 Thunderbird。`check.mjs` 对应项：`MCP 端口 8765 可连` 失败，
detail 里是 `ECONNREFUSED（端口未监听）`。

### ② 扩展是否已启用

```bash
node scripts/check.mjs      # 看「扩展已注册且启用」与「扩展版本与仓库一致」两项
```

或直接看 profile 的 `extensions.json`（TB 可能有若干秒滞后）：

```bash
node -e "const fs=require('fs');const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p+'/extensions.json','utf8'));console.log(j.addons.filter(a=>a.id==='tbmail-mcp@local'))" "C:\Users\<你>\AppData\Roaming\Thunderbird\Profiles\<profile>"
```

- `userDisabled: true` ⇒ 到「附加组件和主题」点一次「启用」。侧载/外来安装默认就是这个状态。
  想以后都不再被禁用：完全退出 TB 后重跑 `npm run install-bridge`（写 `extensions.autoDisableScopes=0`）。
- 数组为空 ⇒ 扩展没装：`node scripts/install.mjs --sideload`，或从 `dist/tbmail-mcp.xpi` 安装。
- `appDisabled: true` ⇒ 被应用禁用（版本不兼容/签名策略），不是用户能点开的，检查 TB 版本与 manifest。

### ③ 注册表项是否指向正确的清单

```bash
reg query "HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp" /ve
```

期望值是 `C:\Users\<你>\AppData\Roaming\tbmail-mcp\local.tbmail.mcp.json`。
bash 里如果 `/ve` 被 MSYS 当成路径，用 `//ve`。

- 键不存在 ⇒ `npm run install-bridge`。
- 指向别处（例如早期 spike 的清单）⇒ 重跑安装器覆盖；并确认「附加组件和主题」里没有残留的 spike 扩展。
- 指向的清单里 `allowed_extensions` 必须是 `["tbmail-mcp@local"]`，扩展 id 不一致时 TB 会**静默拒绝**连接。

### ④ 看宿主日志尾部

```bash
tail -n 30 ~/.tbmail-mcp/bridge.log
```

| 日志 | 说明 |
|---|---|
| `http listening on 127.0.0.1:8765` | 宿主起来了；再往后看有没有 `extension connected` |
| `extension connected v0.1.0` | 管道通，问题在 MCP 客户端侧（token/URL） |
| 完全没有新行 | TB 没拉起宿主：回到 ②③（扩展未启用 / 注册表/清单不对） |
| `shutting down: stdin end` 紧跟启动 | 管道被立刻关闭，通常是扩展侧 `connectNative` 失败或 TB 退出 |
| `HTTP 启动失败(port=8765)` | 端口被占用，见第 5 节 |

> 日志只记连接状态与 op 名，**不含邮件正文与 token**。文件超过 5MB 会轮转成 `bridge.log.1`。

---

## 2. HTTP 401（unauthorized）

含义：请求到了宿主，但 `Authorization` 与 `~/.tbmail-mcp/token` 不匹配。

1. 先看 token 文件本身（内容应为 `Bearer <43 字符 base64url>`）：

   ```bash
   cat ~/.tbmail-mcp/token        # 只在本机看，别粘到聊天/issue 里
   ```

2. 再确认 MCP 客户端配置里 `Authorization` 的**整个值**就是文件内容：

   ```bash
   pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \
     --header "Authorization=!cat C:/Users/<你>/.tbmail-mcp/token"
   ```

   - `!command` 必须覆盖**整个** header 值，不能写成 `Bearer !cat ...`（那样得到的是字面量）。
   - cmd.exe 下没有 `cat`：用 `!type C:\Users\<你>\.tbmail-mcp\token`。
   - pi 会缓存命令结果，**换 token 后必须重启 pi**。

3. 手工验证一次（绕过客户端）：

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" \
     -H "Authorization: $(cat ~/.tbmail-mcp/token)" \
     -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}' \
     http://127.0.0.1:8765/mcp
   ```

   `200` = token 正确；`401` = token 不匹配；`403` = 宿主启动时读不到 token（日志里有
   `token 不可用(...)，/mcp 将全部返回 403`，这是有意的：宁可全拒也不无凭据放行）。

4. 重新生成 token：删掉 `~/.tbmail-mcp/token` → `npm run install-bridge` → 重启 pi。

---

## 3. 扩展显示「已启用」，但 check 说版本不一致

`npm run check` 的「扩展版本与仓库一致」失败，例如：

```
FAIL 扩展版本与仓库一致  — 已注册 v0.0.1「tbmail-mcp spike」，仓库当前 v0.1.0 —— 需重新侧载或安装 dist/tbmail-mcp.xpi
```

含义：TB 里跑的是旧构建（比如早期 spike 版 `v0.0.1「tbmail-mcp spike」`，或者你改了 `extension/` 没重装）。
detail 里的扩展显示名（`defaultLocale.name`）能直接分辨装的是哪个构建 —— 同 id 不同名就是装错了东西。
症状是"体检几乎全绿，但工具行为与代码不一致"—— 这是最难查的一类。

处理：`npm run xpi` 后从文件重装，或 `node scripts/install.mjs --sideload`，然后**重启 TB**。

---

## 4. 装了扩展但重启后变「已禁用」

见第 1 节 ②。核心事实：

- 侧载（`<profile>\extensions\<id>\`）在 `extensions.json` 里是 `foreignInstall: true` + `userDisabled: true`；
- `extensions.autoDisableScopes` 默认 15（含 profile scope），安装器在 **TB 完全退出**时把它设为 `0`；
- TB 运行中写 `prefs.js` 会被 TB 退出时整文件重写覆盖，所以安装器**故意不写**，只提示。

两条等效修法：关掉 TB 重跑 `npm run install-bridge`；或点一次「启用」（点过之后不会再次被禁用）。

---

## 5. 8765 端口被占用

症状：`bridge.log` 里有 `HTTP 启动失败(port=8765)`；或 MCP 客户端连上的是**别的**进程。

```bash
netstat -ano | findstr :8765      # cmd
netstat -ano | grep 8765          # git-bash
```

拿到 PID 再看是谁：

```bash
tasklist /FI "PID eq <PID>"
```

- PID 是残留的 `node.exe`（旧宿主没退出，例如 TB 被强杀）⇒ `taskkill /PID <PID> /F`，然后重启 TB。
- 是被别的程序占用 ⇒ 要么停掉它，要么改端口：端口写在启动器里
  （`%APPDATA%\tbmail-mcp\tbmail-mcp.cmd` 的 `--port`），同时要改 MCP 客户端 URL。
  **改端口后 `check.mjs` 仍检查 8765**（它读的是 `DEFAULT_PORT`），需要同步改脚本或接受该项 FAIL。

---

## 6. `/healthz` 返回什么，能说明什么

```bash
curl -s http://127.0.0.1:8765/healthz     # {"ok":true,"connected":true}
```

| 结果 | 含义 |
|---|---|
| 连不上 | 宿主没在跑：TB 没启动 / 扩展没启用（宿主由 TB 拉起） |
| `connected:false` | 宿主在跑但扩展没连上：扩展被禁用、被卸载，或正在重连（扩展退避 1s→2s→5s→10s） |
| `connected:true` | 链路通；若工具仍报错，看具体错误码 |

`/healthz` 不需要 token（只暴露连通性，不暴露邮件数据）。

---

## 7. 工具报错码速查

| code | 常见原因 | 处理 |
|---|---|---|
| `THUNDERBIRD_NOT_CONNECTED` | 见第 1 节 | 逐环排查 |
| `THUNDERBIRD_TIMEOUT` | 操作超时（普通 op 10s、`get_message` 30s、附件块 20s）；大邮件/慢 IMAP 常见 | 减小 `max_body_chars`、缩小 `ids` 批量、重试 |
| `FOLDER_NOT_FOUND` | `to_folder` 解析不出唯一文件夹 | 先用 `list_folders` 拿准确路径 |
| `MESSAGE_NOT_FOUND` | 邮件已被删除/移动 | 重新 `search_messages` 拿新 id |
| `UNKNOWN_TAG` | 标签名不存在，或大小写/同名歧义 | 工具回包里会带可用标签；用 `key` 或精确名称 |
| `PERMISSION_DENIED` | token 文件不可读/非法；TB 拒绝该操作（如只读文件夹） | 见第 2 节；或换目标文件夹 |
| `ATTACHMENT_TOO_LARGE` | 单附件 > 50MB | 在 TB 里另存，或让发件人用链接 |
| `BAD_REQUEST` | 入参非法（`ids` 超 100、`limit` 越界、`tags` 空数组、发信主题含换行或 `body` 非字符串等） | 按 message 修正入参 |
| `TOOL_DISABLED` | 该工具在扩展选项页被停用，或宿主还没拿到开关状态（fail-closed） | 见第 9 节；`retryable:false`，不要重试 |
| `INTERNAL` | 扩展契约异常/未预期错误 | 看 `bridge.log` 与 TB 控制台；可重启 TB |

---

## 8. 需要重装/重配的信号

| 现象 | 原因 | 修法 |
|---|---|---|
| 换了 Node 版本后宿主起不来 | `.cmd` 里的 node 绝对路径失效 | `npm run install-bridge` |
| 仓库搬到别的盘 | `.cmd` 里的 bundle 绝对路径失效 | `npm run pack` + `npm run install-bridge` |
| 装了别的 Thunderbird 版本（profile 路径变了） | 安装器当时挑的 profile 不再被使用 | 重跑安装器（会重新挑 profile），再 `npm run check -- --profile <目录>` 核对 |
| 安全软件拦了注册表写入 | 安装器 `reg add` 报错、`check` 的注册表项 FAIL | 放行后重跑，或以普通用户（非管理员）重跑 |

---

## 9. 工具调用返回 `TOOL_DISABLED` / 选项页开关

`TOOL_DISABLED`（`retryable:false`）表示这次调用被宿主拦下了：该工具在扩展选项页没有勾选，
或宿主尚未收到扩展的开关状态（fail-closed：此时除 `send_message` 外的 10 个工具按开启对待，但任何调用都被拒绝）。

排查顺序：

1. Thunderbird「附加组件和主题」→ Thunderbird MCP Bridge → **选项**，确认对应工具的勾选框是勾上的。
2. 若刚打开选项页或刚重启 TB，看选项页顶部状态：
   - `MCP 宿主：已连接（v0.1.0）`：扩展与宿主已通信；等 1 秒后让 AI 客户端重新列出工具。
   - `MCP 宿主：未连接（Thunderbird 未运行？）`：宿主没起来或管道没通，回到第 1 节逐环排查。
3. 客户端需支持 `notifications/tools/list_changed`：支持者在开关变化后自动刷新工具列表；
   不支持的客户端可能需要**重连/重启 MCP 客户端**才能看到新开关。直接调用已停用的工具仍返回 `TOOL_DISABLED`。
4. 确认是否只是开关未同步：宿主在 `hello` 后主动拉取 `settings.get`，若扩展未回包（旧版本扩展），
   日志 `~/.tbmail-mcp/bridge.log` 会有相关告警；重装扩展（`npm run xpi` 或 `--sideload`）并重启 TB。

补充语义：

- **`send_message` 默认关闭**：选项页「发送」分组勾选「发送邮件（直接发出）」后，1 秒内宿主会把它加入工具列表。
  首次勾选会弹出 Thunderbird 权限确认（`messages.send` 是可选权限，无法预授予）；如果没有弹窗或点了拒绝，
  开关会保持关闭并显示「未授予发信权限」。调用返回 `PERMISSION_DENIED` 且提示「尚未授予发信权限（messages.send）」时，
  重新勾选一次并在弹窗里点允许即可（也可在 `about:addons` → Thunderbird MCP Bridge → 权限里查看）。
- 开关只影响之后的新调用，已经开始的调用会跑完。
- `send_message` 返回 `delivered:"submitted"` 表示已交给 SMTP，`delivered:"queued"` 表示 TB 离线、信进了发件箱；
  两者都不代表对方收到。每次发送尝试在 `~/.tbmail-mcp/send-audit.log` 有一行记录（不含正文）。
