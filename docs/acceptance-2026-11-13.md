# 验收记录 —— Thunderbird 邮件 MCP 服务 v0.1.0

- 日期：2026-11-13
- 分支：`feat/tbmail-mcp`
- 环境：Windows 10/11，Node v24.11.1，Thunderbird **159.0**（活动 profile `wfnffuru.default-release-1`）
- 账户：1 × IMAP `imap.exmail.qq.com`（`shixy@pharmadl.com`）+ Local Folders
- 扩展：`tbmail-mcp@local` v0.1.0，侧载于 `<profile>\extensions\tbmail-mcp@local\`，`signedState=-1` / `appDisabled=false` / `userDisabled=false` / `active=true`

## 1. 自动化测试

```
node --test "tests/**/*.test.ts"   →  tests 315 / pass 315 / fail 0
npx tsc -p tsconfig.json           →  exit 0
node --check extension/adapters/*.js → 通过
```

覆盖：帧协议、RPC 白名单/超时、token 格式与原子写、路径逃逸、MCP HTTP（401/会话隔离/TTL/413）、
扩展适配（vm 加载真实扩展源码）、跨层 DTO 对拍、负向护栏（无 `send_message`、无 `deletePermanently`、9 个错误码）。

## 2. 真机验收（MCP 真实调用，非 mock）

脚本：`.superpowers/sdd/2026-11-12-thunderbird-mcp/acceptance-run.mjs`（一次性，gitignored）

```
OK   tools/list 恰好 10 个且无 send_message
     create_draft,delete_message,get_attachment,get_message,list_folders,
     mark_read,move_message,search_addressbook,search_messages,set_tags
OK   list_folders 返回真实账户           shixy@pharmadl.com (imap) folders=11
OK   search_messages 命中真实邮件        n=5 total≈5
OK   get_message 取到正文                body_len=699
OK   get_attachment 落盘 + sha256 一致   %USERPROFILE%\Downloads\tbmail-mcp\acceptance-probe.bin size=30660
OK   search_addressbook 可用             n=3
OK   create_draft 成功（未发送）         {"mode":"draft","saved":1,"message_id":14,"draft_folder_path":"/Drafts"}
OK   mark_read 可调用                    {"ok":true,"updated":1,"partial":false,"failed":[]}

汇总：8/8 通过
```

**未发信验证**：`tools/list` 中不存在 `send_message`；扩展 `manifest.json` 未申请 `messages.send`/`compose.send`；
`create_draft` 走 `messages.saveMessage({mode:"draft"})`（静默存草稿，不弹窗），草稿落在 `/Drafts`。

### 2.1 生命周期

| 事件 | 证据 |
| --- | --- |
| TB 启动 → 宿主自动拉起 | `bridge.log`: `http listening on 127.0.0.1:8765 (ttl=1800000ms maxSessions=8)` + `extension connected v0.1.0` |
| TB 退出 → 服务消失 | `bridge.log`: `shutting down: stdin end` + `http closed`；此时 8765 无监听 |
| 宿主被杀 → 自动重连 | 手动 `taskkill` 宿主后 6 秒内扩展重连并重新拉起宿主（`extension connected v0.1.0`），无需重启 TB |

## 3. 验收中发现并修复的真机缺陷

真机第一次跑只过 5/8，暴露出 mock 测试覆盖不到的问题：

| 缺陷 | 表现 | 修复 |
| --- | --- | --- |
| **消息 id 实际是 number** | `search_messages` 返回 `id: 1`，`get_message {id:1}` 被 zod 拒绝（`expected string, received number`） | schema 改为 `string \| number` 双类型、**原样透传不转换**；扩展 `assertMessageId` 同样双类型。补 16 条契约测试 + 端到端回归 |
| **跨层 DTO 字段错位**（Task 8 review 发现） | 扩展回 `folderPath`，宿主读 `folder.path` → `create_draft.draft_folder_path` 恒为 null | 宿主跟随数据源读 `folderPath`，补跨层 vm 对拍测试 |
| **MV2 后台脚本改盘后不热更** | 覆盖扩展文件后不生效，仍跑旧代码 | 运维事实：扩展改动需重启 TB（或 about:debugging 里 reload）；写入文档 |

## 4. 已知限制与未验项

| 项 | 状态 | 说明 |
| --- | --- | --- |
| xpi 图形安装 | **未验证** | `dist/tbmail-mcp-0.1.0.xpi` 由自写 zip 生成（本机无 `zip`），结构已用 PowerShell 独立解压核对（根级 `manifest.json`、17 KB）。**当前可用路径是侧载**（`install.mjs --sideload`），已实测 |
| `about:debugging` 临时载入 | 不可用 | 该环境无「临时载入附加组件」面板；临时扩展本身不跨重启，已弃用该路径 |
| IMAP 大附件 | 未验 | `getAttachmentFile` 无流式 API，50MB 附件在 TB 侧峰值内存约 2 倍；超时 20s，慢网络可能 `THUNDERBIRD_TIMEOUT` |
| 加密邮件附件 | 未验 | 解密失败映射 `INTERNAL`；嵌套加密 `partName` 是否稳定未测 |
| 搜索分页 `has_more` 准确性 | 未验 | TB `startSearch` 是后台异步扫描，首屏未完成时可能多报 `has_more`；已用 `pagination`/`total_exact` 显式标注 |
| 多 account 草稿归属 | 已知 | `saveMessage` 用默认身份；多账户时草稿落默认账户，工具无 `account` 参数 |
| `move`/`delete` 计数 | 已知 | 返回的是**请求数**（`requested`），TB 对已在目标文件夹的邮件静默跳过 |
| IMAP 文件夹名编码 | 观察 | 部分 IMAP 文件夹 `path` 是 modified UTF-7（如 `/&eYWQUw-`）；用 id 或 `folders.resolve` 的包含匹配可正常工作 |
| 发信 | **刻意不做** | 需升到 C 档时：加 `messages.send` 权限 + `TBMAIL_ALLOW_SEND=1` 才注册 `send_message` |

## 5. 接入 MCP 客户端（pi）——实测输出

```bash
# 注意：--header 语法是 KEY=VALUE（不是 KEY: VALUE，写错会报 --header expects KEY=VALUE）
$ pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \
    --header "Authorization=!cat C:/Users/<你>/.tbmail-mcp/token"
Added global MCP server "thunderbird" in C:\Users\<你>\.pi\agent\mcp.json.

$ pi mcp list
thunderbird: connected, 10 tools (codemode, global)
  http://127.0.0.1:8765/mcp
  tools: list_folders, search_messages, get_message, get_attachment, search_addressbook,
         create_draft, move_message, mark_read, set_tags, delete_message
```

> `!cat <token 文件>`：pi 每次连接时现读 token（文件内容本身就是 `Bearer <43字符>`），
> 重新生成 token 后无需改配置。
> 前提：Thunderbird 正在运行（服务随 TB 生命周期存在）。
> 若 Thunderbird 未运行，工具调用会返回 `THUNDERBIRD_NOT_CONNECTED`（可重试）。

## 6. 复验命令

```bash
npm run check                      # 11 项体检（token/注册表/清单/端口/连接/扩展版本）
node --test "tests/**/*.test.ts"   # 318 项
npm run pack                       # 重打 bundle 与 xpi（改扩展后必须重启 TB 才生效）
```
