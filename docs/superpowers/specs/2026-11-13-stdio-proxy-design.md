# stdio 入口（供只支持 stdio 的 MCP 客户端接入）

- 日期：2026-11-13
- 状态：已确认实现
- 关联：`docs/superpowers/specs/2026-11-12-thunderbird-mcp-design.md`（主设计）

## 1. 要解决什么

主服务只提供 **streamable HTTP**（`127.0.0.1:8765/mcp` + Bearer）。
Claude Desktop、以及部分只实现了 stdio 的客户端无法直连；现状只能让用户挂 `npx mcp-remote` 代理，
代价是：配置里明文放 token、首次启动要联网拉包、多一层第三方依赖。

## 2. 关键约束（为什么不能用「同一进程切 stdio」）

主宿主进程的 stdin/stdout **已被 native messaging 通道占用**（与 Thunderbird 通信）。
所以 stdio 入口不可能是"主宿主换个传输"，只能是**独立进程内的转发器（proxy）**：

```
MCP 客户端 ──stdio──> [stdio proxy 进程] ──streamable HTTP──> 127.0.0.1:8765/mcp ──> 宿主 ──native──> TB
```

## 3. 设计

### 3.1 组件

- 新入口 `src/stdio/main.ts`，实现：用 SDK `Client` + `StreamableHTTPClientTransport` 连远端，
  再用 SDK `Server` + `StdioServerTransport` 对本地客户端暴露；请求处理**纯转发**：
  - `tools/list` → 远端 `listTools()`
  - `tools/call` → 远端 `callTool(params)`
  - 不实现 resources / prompts（远端的没有）
- 不做工具名映射、不做参数改写、不做结果加工——proxy 的职责就是"让传输变成 stdio"。

### 3.2 配置

| 项 | 默认 | 覆盖 |
| --- | --- | --- |
| 远端 URL | `http://127.0.0.1:8765/mcp` | `TBMAIL_BRIDGE_URL` |
| token 文件 | `~/.tbmail-mcp/token` | `TBMAIL_TOKEN_FILE` |
| 日志 | stderr | — |

**硬规则：stdout 只能写 JSON-RPC 帧**，任何日志/提示一律走 stderr（否则客户端解析失败）。

### 3.3 失败语义

| 情况 | 行为 |
| --- | --- |
| token 文件缺失/格式非法 | stderr 输出明确指引（跑 `npm run check`、确认 TB 已启动），`exit 1` |
| 远端连不上（TB 没开） | stderr 输出 `Thunderbird 未运行？`，`exit 1` |
| 远端 401 | stderr 输出"token 与宿主不一致"，`exit 1` |
| 运行中远端断开 | 不自杀：把错误作为 JSON-RPC error 回给客户端，等下次调用重连（SDK Client 自带重连） |

不静默、不挂起——客户端要能立刻看到原因。

### 3.4 打包

沿用主宿主的「ESM bundle + CJS 引导」模式：`dist/stdio.mjs` + `dist/stdio.cjs`，
客户端配置可直接 `command: node`, `args: ["C:\\...\\dist\\stdio.cjs"]`。

## 4. 测试

- 单测：配置解析（env 覆盖、URL 规范化、token 读取失败的错误类型）
- e2e（真进程）：
  1. 起一个假远端（SDK `StreamableHTTPServerTransport`，1 个工具），spawn `src/stdio/main.ts`，
     用 SDK `StdioClientTransport` 当客户端 → `tools/list` 与 `tools/call` 都透传正确
  2. 远端 401 → 进程以非 0 退出且 stderr 有可读原因
  3. 断言 stdout 全程无日志噪音（只允许 JSON-RPC 行）
- 变异自证：把 `tools/call` 改成不转发参数 → e2e 红；把 stdout 日志加回去 → 断言红

## 5. 非目标

- 不做远程（非本机）接入
- 不在 proxy 里做鉴权/限流（远端已有）
- 不做 resources/prompts 转发
