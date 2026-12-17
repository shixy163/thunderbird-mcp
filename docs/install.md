# 安装与配置

本文是 Thunderbird MCP 服务的完整安装说明。只想跑起来的读 [README](../README.md) 的三步即可。

## 0. 前置条件

| 项 | 要求 | 说明 |
|---|---|---|
| 系统 | Windows | native messaging 走 `HKCU` 注册表 + `%APPDATA%` 布局，安装器只支持 Windows |
| Node | ≥ 24（推荐）；≥ 22.6 需加 `--experimental-strip-types` | 宿主用 Node 直接跑 `dist/bridge.cjs`；`scripts/**` 与 `src/**` 直接 `import` `.ts`，依赖 Node 原生 type-stripping（Node 24 默认开启，22.6–23.5 要靠 flag） |
| Thunderbird | 159.x（实测） | 需要 `manifest_version: 2` 的 persistent background + `nativeMessaging` |
| 权限 | 普通用户即可 | 只写 `HKCU`（不是 `HKLM`），不需要管理员 |

**不需要**改 `xpinstall.signatures.required`。TB 159 的构建是 `MOZ_REQUIRE_SIGNING=false`，
实测未签名扩展 `signedState=-1` 但 `appDisabled=false`，重启后仍常驻（见 `docs/spike-0-results.md` §7.2）。
那个开关只增加"关掉全局签名校验"的风险，对安装没有帮助。

## 1. 打包

```bash
npm install
npm run pack
```

> **Node 版本**：`scripts/**` 直接 `import` `.ts`（复用 `src/` 与 `scripts/lib/` 的类型化实现），
> 因此需要 Node 原生 type-stripping：**Node ≥ 24 默认可用**；Node 22.6–23.5 要加 `--experimental-strip-types`。
> `package.json` 里的 npm script 都已带上该参数（在 Node 24 上是无害 no-op），
> 直接手敲 `node scripts/xxx.mjs` 时才需要自己加。
> 四个入口脚本（`install` / `uninstall` / `check` / `pack`）顶部都有能力自检：
> 版本不够时会打印明确指引并以退出码 1 结束，不会抛出一堆 `ERR_UNKNOWN_FILE_EXTENSION` 栈。

产物（`dist/` 已被 gitignore）：

| 文件 | 作用 |
|---|---|
| `dist/bridge.mjs` | 宿主 bundle（esbuild，`platform=node`，ESM，含 SDK 依赖约 1.5MB，自包含） |
| `dist/bridge.cjs` | CJS 引导入口（3 行），`.cmd` 启动器调它 |
| `dist/tbmail-mcp-0.1.0.xpi` / `dist/tbmail-mcp.xpi` | 扩展包，根目录带 `manifest.json`（版本号取 `extension/manifest.json`） |

为什么宿主是「ESM bundle + CJS 引导」而不是单个 `.cjs`：`src/bridge/main.ts` 用了**顶层 await**
（等 `startHttp()` 解析），esbuild 的 `--format=cjs` 直接报
`Top-level await is currently not supported with the "cjs" output format`。
改源码结构不在安装器范围内，因此 bundle 走 ESM，另补一个 CJS 引导文件让宿主入口仍是 `bridge.cjs`。

`pack.mjs` 自带 zip 写入（本机没有 `zip` 命令，`Compress-Archive` 拒绝 `.xpi` 扩展名），
并用 PowerShell 的 `System.IO.Compression.ZipFile` **独立解压校验**一遍：根级 `manifest.json` 存在、条目齐全。
zip 时间戳固定为 1980-01-01，所以同样的输入产出逐字节相同的 xpi（可用 sha256 对比）。

其他用法：

```bash
npm run xpi              # 只重打 xpi（改了 extension/ 之后）
node scripts/pack.mjs --skip-xpi   # 只打宿主
```

## 2. 安装宿主

```bash
npm run install-bridge          # 真正写入
node scripts/install.mjs --dry-run   # 只看将要做什么，不写任何东西
```

它做 6 件事：

| # | 动作 | 位置 |
|---|---|---|
| 1 | 生成/复用 token（32 字节 base64url，内容为 `Bearer <token>`） | `~/.tbmail-mcp/token`（权限 0600） |
| 2 | 写宿主启动器 `.cmd`（node 路径来自 `process.execPath`，**不硬编码盘符**） | `%APPDATA%\tbmail-mcp\tbmail-mcp.cmd` |
| 3 | 写 native messaging 清单 | `%APPDATA%\tbmail-mcp\local.tbmail.mcp.json` |
| 4 | 写注册表默认值 → 清单绝对路径 | `HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp` |
| 5 | TB **未运行**时写 `extensions.autoDisableScopes=0` | `<profile>\prefs.js` |
| 6 | 可选 `--sideload`：把 `extension/` 拷进 profile | `<profile>\extensions\tbmail-mcp@local\` |

清单内容：

```json
{
  "name": "local.tbmail.mcp",
  "description": "Thunderbird MCP bridge",
  "path": "C:\\Users\\<你>\\AppData\\Roaming\\tbmail-mcp\\tbmail-mcp.cmd",
  "type": "stdio",
  "allowed_extensions": ["tbmail-mcp@local"]
}
```

启动器内容（CRLF）：

```bat
@echo off
"D:\Program Files\nodejs\node.exe" "D:\Code\thunderbird_skill\dist\bridge.cjs" --port 8765 --token-file "C:\Users\<你>\.tbmail-mcp\token" --log-file "C:\Users\<你>\.tbmail-mcp\bridge.log"
```

TB 实测**接受 `.cmd` 作为 native host 的 `path`**（`docs/spike-0-results.md` §7.3：日志里出现
`host started pid=… argv=…node.exe …`）。`@echo off` 是必须的：native messaging 的 stdout 是帧通道，
cmd 自己多输出一个字节就会毁掉协议。

### 关于 `extensions.autoDisableScopes`

侧载/外来安装（`foreignInstall: true`）会被 Thunderbird 默认禁用（`userDisabled: true`），
表现为"装了但没生效"。`extensions.autoDisableScopes` 默认值 15（含 profile scope），设为 `0` 才能免掉这一步。

安装器的策略是**安全优先**：

- TB **完全退出** ⇒ 直接改 `prefs.js`（此时 TB 不会覆盖你的修改，下次启动读入生效）。
- TB **正在运行**（或 `tasklist` 探测失败、无法确认）⇒ **不改 prefs.js**，只打印提示。
  原因：`prefs.js` 是 TB 退出时按内存状态整文件重写的，运行期写进去会被静默覆盖 —— 那才是"
  脚本说成功、实际没生效"的假成功。
- profile 的 `user.js` 里另有 `extensions.autoDisableScopes` 值时，不改 `user.js`（它优先于 `prefs.js`），
  只提示你手工改。脚本不替你动 `user.js`。

所以看到这条提示是**正常**的：

```
WARN  Thunderbird 正在运行，未改 prefs.js（TB 退出时会整文件重写，此刻写入会被静默覆盖）。
         → 完全退出 Thunderbird 后重跑 node scripts/install.mjs，或重启后到「附加组件和主题」点一次「启用」。
```

两条等效路径：**关掉 TB 重跑安装器**，或**让用户点一次「启用」**（点过之后 TB 不会再禁用它）。

## 3. 装扩展

两条路径，任选其一：

**A. 侧载（推荐；本机已实测，不依赖 xpi 安装链路）**

```bash
node scripts/install.mjs --sideload
```

它把 `extension/` 整个目录拷到 `<profile>\extensions\tbmail-mcp@local\`（先删旧目录再写）。
重启 TB 后同样会被 `userDisabled`，需点一次「启用」—— 除非第 2 步已经写好 `autoDisableScopes=0`。

**B. 从文件安装（xpi）**

附加组件和主题 → 齿轮 → **从文件安装附加组件** → 选 `dist/tbmail-mcp.xpi` → 添加 → 重启 Thunderbird。

> ⚠️ xpi 由 `pack.mjs` 自写 zip 生成（本机无 `zip` 命令），结构已独立解压核对，
> 但 **TB 本体是否接受该 zip 尚未实测**；若安装报「文件损坏」，改用 A。

改完 `extension/` 的代码必须重新侧载或重装 xpi，否则 TB 里跑的还是旧版本
（`npm run check` 的「扩展版本与仓库一致」就是抓这个）。MV2 后台脚本只在 TB 启动时读盘，**必须重启 TB**。

### 工具开关与发信（选项页）

装好扩展后，在 Thunderbird「附加组件和主题」→ Thunderbird MCP Bridge → **选项** 打开选项页：

- 11 个工具按「读 / 写 / 发送」分组，逐项勾选即生效（无需保存）。
- **`send_message` 默认关闭**，必须在选项页手动勾选「发送邮件」后才会出现在 AI 的工具列表里；
  AI 侧没有任何工具能改这些开关。
- **首次勾选发信会弹出 Thunderbird 权限确认**：`messages.send` 是 TB 的可选权限
  （`OptionalOnlyPermission`，不能写进 `manifest.permissions` 预授予），只能在你的点击手势里申请。
  选「拒绝」则开关保持关闭并显示红色提示；「全部启用」被拒绝时其余 10 个工具照常启用、发信保持关闭。
- **取消勾选「发送邮件」、点「全部停用」或「恢复默认」会撤销该权限**；如果你在
  `about:addons` → 权限里手动撤销了发信权限，扩展也会自动把 `send_message` 开关关掉，
  不会出现「开关开着但一调就报 `PERMISSION_DENIED`」的不一致状态。
- 顶部显示 `MCP 宿主：已连接（v0.2.0）` 或 `未连接（Thunderbird 未运行？）`，用于快速判断扩展是否连上宿主。
- 三个总按钮：「全部启用」「全部停用」「恢复默认（10 开 1 关）」。
- 开关状态存在扩展的 `browser.storage.local`（键 `toolSwitches`）；改了开关不需要重启 TB，
  宿主会收到 `settings.changed` 通知并向已连上的 MCP 客户端发 `tools/list_changed`。
- 选项页依赖的脚本是 `extension/storage.js`（已加进 `manifest.json` background 脚本列表与 `background.scripts`），
  选项页为纯静态页 `extension/options.html`（无构建、无内联脚本）。

## 4. 接到 pi

```bash
pi mcp add thunderbird --url http://127.0.0.1:8765/mcp \
  --header "Authorization=!cat C:/Users/<你>/.tbmail-mcp/token"
pi mcp list
```

- token 文件内容已含 `Bearer ` 前缀，所以**整个文件内容**就是 `Authorization` 的值。
- pi 用 `!command` 做命令替换，命令必须覆盖整个值。Windows cmd.exe 下 `cat` 不可用，换成：
  `--header "Authorization=!type C:\Users\<你>\.tbmail-mcp\token"`。
- pi 会缓存 `!command` 的结果（进程生命周期内），所以 **轮换 token 后要重启 pi**。
- 也可以直接写 `~/.pi/agent/mcp.json`：

```json
{
  "mcpServers": {
    "thunderbird": {
      "url": "http://127.0.0.1:8765/mcp",
      "headers": { "Authorization": "!cat C:/Users/<你>/.tbmail-mcp/token" },
      "description": "本机 Thunderbird 邮件（只读检索 + 草稿/移动/标签/删除 + 可选发信 send_message）"
    }
  }
}
```

验证：

```bash
npm run check       # 全链路逐项 OK/FAIL
pi mcp list         # 应显示 11 个工具且 connected（send_message 默认关闭，实际暴露 10 个）
```

## 5. 日常维护

| 场景 | 要做的事 |
|---|---|
| 改了 `src/**`（宿主） | `npm run pack` → 重跑 `npm run install-bridge`（启动器里是绝对路径，但同时会更新 token/注册表状态）→ 重启 TB 或等扩展重连 |
| 只改了 `extension/**` | `npm run xpi` 或 `node scripts/install.mjs --sideload` → 重启 TB |
| 换了 Node 版本/安装路径 | 重跑 `npm run install-bridge`（`.cmd` 里的 node 路径是安装时固化的） |
| 仓库搬家 | `npm run pack` → `npm run install-bridge`（`.cmd` 里是 bundle 的绝对路径） |
| 怀疑 token 泄露 | 删 `~/.tbmail-mcp/token` → `npm run install-bridge` 重新生成 → 重启 pi（客户端缓存了 `!command` 结果） |
| 无 port 8765 占用 | 见 `docs/troubleshooting.md` |

## 6. 卸载

```bash
node scripts/uninstall.mjs --dry-run     # 先看会删什么
npm run uninstall-bridge                 # 删除注册表项 + 清单 + 启动器
npm run uninstall-bridge -- --purge      # 连 token 与日志一起删
```

- 默认**保留** token 与日志（凭据/运行记录，误删后客户端要重配）。
- 注册表项**只在它的默认值等于本安装清单**时才删。值被手工改指到别处（例如你自己的 native host）时，
  默认跳过并打 `WARN`，因为删了会连带弄丢别人的配置；确认要删就加 `--force`：
  `node scripts/uninstall.mjs --force`。
- **不删** Thunderbird 里的扩展：请到「附加组件和主题」自行移除。侧载的扩展目录
  `<profile>\extensions\tbmail-mcp@local\` 要一起删掉，否则 TB 会继续尝试拉起已卸载的宿主。
- **不回滚** `extensions.autoDisableScopes`：那是你 profile 的偏好，脚本没资格替你改回去。
- 早期 spike 留下的 `run-host.cmd` / `ping-host.js` / `spike-host.log` 不会被自动删除（uninstall 会列出来提示）。

## 7. 安全边界

- 宿主只监听 `127.0.0.1:8765`，`/mcp` 必须带 Bearer token；`/healthz` 无鉴权但只回 `{ok, connected}`。
- token 是 32 字节随机数，落在 `~/.tbmail-mcp/token`（0600），**不进日志、不进 git**。
- 日志 `~/.tbmail-mcp/bridge.log` 超过 5MB 轮转为 `.1`，只记连接状态与 op 名。
- 扩展预授予权限只含读、草稿、移动、更新、删除、标签、通讯录和 `storage`；**发信权限（`messages.send`）是可选权限**，
  只有你在选项页勾选「发送邮件」并在权限弹窗里点允许后才会授予，取消勾选/全部停用/恢复默认即撤销；
  没有任何 `compose.send`、账号设置或永久删除权限。

## 8. 已知限制

- Node 22.6–23.5 上直接手敲 `node scripts/install.mjs` 会先被能力自检拦下（退出码 1，带指引）——
  那不是 bug：`scripts/**` 直接 `import` `.ts`，没 `--experimental-strip-types` 就加载不了。
  用 `npm run install-bridge`（已内置该参数）或自己加参数。Node ≥ 24 无此问题。
- `.cmd` 启动器依赖绝对路径：仓库搬迁、Node 换位置、重装包管理器之后必须重跑安装。
- 多 profile 时安装器自动挑选（优先级：唯一 profile > 已装本扩展 > `profiles.ini` 的 `Default=1` > 目录名含 `.default`），
  并会打印选中的路径；`check.mjs` 支持 `--profile <目录>` 钉死。
- 未做代码签名：xpi 是未签名扩展（TB 该构建不强制签名），宿主是 `node .cmd`；如果换到强制签名的发行版，
  需要走 `docs/spike-0-results.md` §9 记录的退路（AMO 签名 / SEA 单 exe）。
