# 验收记录 —— 工具开关 + send_message（扩展 v0.2.0）

- 日期：2026-12-17
- 分支：`feat/send-message`
- 环境：Windows，Node 26.13.1，Thunderbird **159.0**（profile `wfnffuru.default-release-1`）
- 扩展：`tbmail-mcp@local` v0.2.0（侧载），manifest `permissions` 9 项 + `optional_permissions: ["messages.send"]`

## 1. 自动化门禁

```
npm test                 → 405 pass / 0 fail
npm run typecheck        → 0 error
npm run pack             → dist/tbmail-mcp-0.2.0.xpi（26 KB）
node scripts/check.mjs   → 11 OK / 0 FAIL
```

## 2. 真机验收（MCP 真实调用）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 默认工具集 | ✅ 11 个 | `tools/list` 含 `send_message`；默认 10 开 1 关，用户勾选授权后为 11 |
| 2 | 首次勾选「发送邮件」触发可选权限 | ✅ | `browser.permissions.request({permissions:["messages.send"]})` 成功；`extension-preferences.json` 中 `permissions: ["messages.send"]` |
| 3 | 取消勾选单工具实时生效 | ✅ | 取消「搜索邮件」后 `tools/list` 少 1 个；调用 `search_messages` 返回 `{"ok":false,"code":"TOOL_DISABLED","message":"该工具已在 Thunderbird 选项页中被禁用","retryable":false}` |
| 4 | 全部停用 | ✅ | `settings updated: enabled=0/11`；`tools/list` 为 0 个；同会话调用任意工具返回 `TOOL_DISABLED`；MCP 连接不断 |
| 5 | 全部启用 | ✅ | 权限已授予时点击立即恢复 11 个工具；权限被撤销时先弹出授权提示，允许后需再点一次（见 §3） |
| 6 | 重启保持 | ✅ | 取消「删除邮件」后重启 Thunderbird：`tools/list` 仍为 10 个且不含 `delete_message` |
| 7 | 在线发信 | ✅ | `send_message` 返回 `{"ok":true,"delivered":"submitted","queued_to_outbox":false,"message_id":"7bf7499b-..."}`；`send-audit.log` 仅记元数据（无正文） |
| 8 | 离线发信 | ✅ | 切到脱机后返回 `{"ok":true,"delivered":"queued","queued_to_outbox":true,"message_id":5}` |
| 9 | 审计不记正文 | ✅ | `~/.tbmail-mcp/send-audit.log` 字段为 `ts/tool/to/cc/bcc/subject/body_chars/ok/delivered` |
| 10 | 扩展版本对齐 | ✅ | `check.mjs` 校验仓库 manifest v0.2.0 与 profile 注册一致 |

## 3. 验收中发现的真实行为（需知悉）

### 3.1 `messages.send` 在 TB 159 是 OptionalOnlyPermission

- 写进 `manifest.permissions` 会被忽略、也不注入 `sendMessage`（报 `messenger.messages.sendMessage is not a function`）。必须放 `optional_permissions`，并在用户手势内调用 `browser.permissions.request()`。
- **授权确认不是模态对话框**：Thunderbird 把提示挂在主窗口右上角拼图图标（附加组件通知）上；不点开/不点「允许」时 `request()` 的 Promise 一直 pending，复选框看似已勾选但开关并未写入。
- 「全部停用」「恢复默认」会同时 `permissions.remove` 撤销 `messages.send`；之后再点「全部启用」需要重新授权，允许后需**再点一次**「全部启用」（若在允许前关闭了选项页，页面上下文销毁，写入开关那一步不会执行）。
- 外部撤销权限（`permissions.onRemoved`）时后台会把 `send_message` 开关置 false；启动时用 `permissions.contains` 对齐一次。

### 3.2 发信成功 ≠ 副本保存成功（已知限制）

- 发信时若 Thunderbird 无法把副本写入「已发送」文件夹（网络/文件夹访问错误），会弹出模态窗口「保存消息：您的邮件已发送，但由于网络或文件访问错误，未能将副本放入发件备份文件夹中」。
- 该模态框会阻塞 `messages.sendMessage` 的 Promise，导致 MCP 宿主 60s 后返回 `THUNDERBIRD_TIMEOUT`，但**邮件实际上已经发出**——存在“工具报超时、实际已发送”的歧义，模型重试可能造成重复发信。
- 处理建议（后续）：在工具描述/故障排查中说明；或发信时用 `overrideDefaultFccFolder` 显式控制副本策略（需产品决策）。

## 4. 未验/后续

- 图形化 xpi 安装仍未实测（侧载路径已可用）。
- `deletePermanently` / `compose.send` 仍禁用于负向测试。
- 可选权限提示文案为英文（Thunderbird 自带 `messages.send` 权限说明），非本扩展控制。
