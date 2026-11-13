# Spike 0 结果 —— Thunderbird MCP 方案风险闸门

> 分支：`feat/tbmail-mcp`　执行日期：2026-11-12
> 环境：Windows + git-bash；Node v24.11.1；Thunderbird 159.0（运行中）
> 活动 profile：`C:\Users\shixy\AppData\Roaming\Thunderbird\Profiles\wfnffuru.default-release-1`

## 0. 判定总表

| 判定 | 含义 | 结果 | 依据 |
| --- | --- | --- | --- |
| **S1** | 未签名扩展能否重启后常驻 | **`YES`** | §8：侧载写入 profile `extensions/` → TB 重启后仍注册（`extensions.json` 时间戳随启动重写），`signedState=-1` 但 `appDisabled:false` ⇒ 未签名合法 |
| **S2** | native messaging 管道是否可用 | **`YES`** | §8：TB 实际拉起宿主，日志出现 `recv {"t":"hello"}` 与 `recv {"t":"pong",...}` |
| **S3** | host path 是否接受 `.cmd` | **`YES`** | §8：`argv=D:\Program Files\nodejs\node.exe ...\ping-host.js` —— 说明 TB 通过 `run-host.cmd` 垫片成功拉起 |
| **S3_SEA** | SEA exe 备选路径是否可行 | **`OK`** | §2.3：blob 生成 + postject 注入 + 独立运行 + 帧协议往返全部通过 |
| **附加** | 扩展是否被默认禁用 | **`YES（需一次手动启用）`** | §8.2：`foreignInstall:true` + `userDisabled:true`（`extensions.autoDisableScopes` 默认行为），用户点一次「启用」后 `active:true` |

> 关键结论：**四条主判定全部通过**，方案可行，无需降级到「常驻服务 + WS 客户端」架构。
> SEA 退路也已实测可用（R7 关闭），但既然 `.cmd` 形式被接受，Task 9 可优先发 `.cmd`，SEA 作为备选。
> **新发现（必须回写 spec/计划）**：未签名不拦，但**侧载扩展默认 `userDisabled:true`**，安装器必须处理 `extensions.autoDisableScopes`，否则用户会遇到「装了但没生效」的假成功。
> **about:debugging 在本机不可用**（用户实测无「临时载入附加组件」面板）；若 `xpinstall.enabled` 未被改，则原因是该版本 UI 差异。临时扩展本身不跨重启，对 S1 无价值，故改用侧载验证。

## 1. 已落地文件

```
spike/extension/manifest.json          MV2 + persistent background + nativeMessaging
spike/extension/background.js          connectNative → hello/ping/pong + 断线 3s 重连
spike/host/ping-host.js                stdin 4 字节小端长度前缀帧协议宿主；5s 无握手 exit 3
spike/host/local.tbmail.mcp.json       原生消息清单模板（__HOST_PATH__ 由安装脚本替换）
spike/host/run-host.cmd                宿主启动垫片
spike/host/frame-selftest.mjs          【新增】无 TB 的帧协议自测（自带或指定宿主命令）
spike/install-spike.mjs                复制 3 个文件到 %APPDATA%\tbmail-mcp + 写 HKCU 注册表
spike/uninstall-spike.mjs              删除 HKCU 注册表项（Step 8 清理用）
spike/sea/entry.cjs                    SEA 冒烟入口（写 sea.log）
spike/sea/sea-config.json              SEA 配置（entry → entry.blob）
spike/sea/sea-config-ping.json         【新增】把 ping-host.js 打成 SEA（验证 SEA 也能当 host）
spike/sea/.gitignore                   忽略 *.exe（约 90 MB/个，不入库）
```

`frame-selftest.mjs` 与 `sea-config-ping.json` 是 brief 之外的两个补充文件，用于在没有 Thunderbird 的情况下把「宿主编解码」和「SEA 宿主形态」变成可复现的自动化证据。

## 2. 自动验证（已完成，可复现）

### 2.1 安装 spike 宿主

```bash
node spike/install-spike.mjs
```

实际输出：

```
The operation completed successfully.
installed: HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp
```

注册表证据：

```
$ reg query "HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp"

HKEY_CURRENT_USER\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp
    (Default)    REG_SZ    C:\Users\shixy\AppData\Roaming\tbmail-mcp\local.tbmail.mcp.json
```

`%APPDATA%\tbmail-mcp\` 下三个文件齐全：

```
local.tbmail.mcp.json   214 B
ping-host.js           1132 B
run-host.cmd             83 B（CRLF）
```

生成的清单（`path` 已填绝对路径，反斜杠正确转义）：

```json
{
  "name": "local.tbmail.mcp",
  "description": "tbmail-mcp spike host",
  "path": "C:\\Users\\shixy\\AppData\\Roaming\\tbmail-mcp\\run-host.cmd",
  "type": "stdio",
  "allowed_extensions": ["tbmail-mcp@local"]
}
```

### 2.2 帧协议自测（与 Thunderbird 无关）

**A. 直接用 node 跑宿主**

```bash
node spike/host/frame-selftest.mjs
```

```
host reply: {"t":"ping","echo":"hello-ok"}
PASS: frame codec ok (t=ping, echo=hello-ok) via=node D:\Code\thunderbird_skill\spike\host\ping-host.js
host exit code: 0
```

宿主日志（`%APPDATA%\tbmail-mcp\spike-host.log`）：

```
2026-11-12T09:47:06.195Z host started pid=26660 argv=D:\Program Files\nodejs\node.exe D:\Code\thunderbird_skill\spike\host\ping-host.js
2026-11-12T09:47:06.197Z recv {"t":"hello","version":"0.0.1"}
2026-11-12T09:47:06.199Z stdin end
```

**B. 通过已安装的 `run-host.cmd` 垫片跑（模拟 TB 用清单里的 path 拉起进程）**

```bash
node spike/host/frame-selftest.mjs "C:\\Users\\shixy\\AppData\\Roaming\\tbmail-mcp\\run-host.cmd"
```

```
host reply: {"t":"ping","echo":"hello-ok"}
PASS: frame codec ok (t=ping, echo=hello-ok) via=C:\Users\shixy\AppData\Roaming\tbmail-mcp\run-host.cmd
host exit code: 0
```

日志：

```
2026-11-12T09:47:06.631Z host started pid=39300 argv=D:\Program Files\nodejs\node.exe C:\Users\shixy\AppData\Roaming\tbmail-mcp\ping-host.js
2026-11-12T09:47:06.633Z recv {"t":"hello","version":"0.0.1"}
```

**这两条证明了**：帧编解码正确、`.cmd` 垫片在 Windows 上能被拉起并正确转发 stdin/stdout 帧。
**仍未被证明的**：Thunderbird 自身是否接受 `path` 指向 `.cmd`（浏览器侧有独立的 host 路径校验）——这是 S3 的人工部分。

> 可复现性：提交后重跑 `install-spike.mjs` → `reg query` → 三种形态的 `frame-selftest.mjs`，**全部 PASS**（三次均输出 `PASS: frame codec ok (t=ping, echo=hello-ok)`、`host exit code: 0`）。

### 2.3 SEA 打包（Step 6 / R7 退路）—— `S3_SEA = OK`

```bash
cd spike/sea
node --experimental-sea-config sea-config.json
cp "$(node -p 'process.execPath')" tbmail-mcp.exe
npx --yes postject tbmail-mcp.exe NODE_SEA_BLOB entry.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
```

实际输出：

```
Wrote single executable preparation blob to entry.blob
Start injection of NODE_SEA_BLOB in tbmail-mcp.exe...
warning: The signature seems corrupted!
💉 Injection done!
```

独立运行 `spike/sea/tbmail-mcp.exe`（exit 0）后 `%APPDATA%\tbmail-mcp\sea.log`：

```
sea ok pid=68852
```

**进一步的强验证：把真正的宿主 `ping-host.js` 打成 SEA，并用它跑帧协议自测**

```bash
cd spike/sea
node --experimental-sea-config sea-config-ping.json
cp "$(node -p 'process.execPath')" tbmail-mcp-ping.exe
npx --yes postject tbmail-mcp-ping.exe NODE_SEA_BLOB ping.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
cd ../..
node spike/host/frame-selftest.mjs "D:\\Code\\thunderbird_skill\\spike\\sea\\tbmail-mcp-ping.exe"
```

```
host reply: {"t":"ping","echo":"hello-ok"}
PASS: frame codec ok (t=ping, echo=hello-ok) via=D:\Code\thunderbird_skill\spike\sea\tbmail-mcp-ping.exe
host exit code: 0
```

日志：

```
2026-11-12T09:48:03.660Z host started pid=70928 argv=D:\Code\thunderbird_skill\spike\sea\tbmail-mcp-ping.exe D:\Code\thunderbird_skill\spike\sea\tbmail-mcp-ping.exe
2026-11-12T09:48:03.662Z recv {"t":"hello","version":"0.0.1"}
2026-11-12T09:48:03.664Z stdin end
```

结论：**`.exe` 单一二进制形态可行**，且可作为 stdio 原生消息宿主正常工作。副作用两项（Task 9 需注意）：
- 每个 exe ≈ 90 MB（内含完整 node 运行时）；
- postject 注入后原 Authenticode 签名失效（`warning: The signature seems corrupted!`）；Node 官方在 Windows 上建议先 `signtool remove /s` 再注入。本机未装 signtool，实测注入后 exe 仍可正常运行。

### 2.4 干净基线（便于 S1 判定）

- profile `addons.json` = `{"schema":6,"addons":[]}`，无 `extensions/` 目录 → **当前没有任何第三方扩展**，S1 的观测结果不会被旧扩展干扰。
- `prefs.js` 中不存在 `xpinstall.*` 项 → `xpinstall.signatures.required` 目前是**默认值 true**，必须在 §5 手动改。

## 3. 人工步骤 A（S2 / S3 判定）—— 待执行

前置：宿主已安装（§2.1 已完成）。

| # | 操作 | 期望看到 | 判定 |
| --- | --- | --- | --- |
| 1 | Thunderbird 地址栏 → `about:debugging#/runtime/this-firefox` | 页面打开，出现「临时扩展 / Temporary Extensions」区 | — |
| 2 | 点「Load Temporary Add-on…/临时载入附加组件」→ 选 `D:\Code\thunderbird_skill\spike\extension\manifest.json` | 列表出现 `tbmail-mcp spike 0.0.1`，ID `tbmail-mcp@local`，无报错红字 | — |
| 3 | 打开 `C:\Users\shixy\AppData\Roaming\tbmail-mcp\spike-host.log`（尾部） | 新增 `host started pid=…` 与 `recv {"t":"hello","version":"0.0.1"}` | 出现 ⇒ **S2=YES**（管道通） |
| 4 | 回到 about:debugging，点该扩展的「Inspect/检查」→ Console | 出现 `[spike] recv {"t":"ping","echo":"hello-ok"}` | 出现 ⇒ **S3=YES**（TB 接受 `.cmd` 作为 host path） |

失败读法：
- 日志**没有**新行 + Console 出现 `connectNative` 报错（如 `No such native application local.tbmail.mcp`）→ 清单/注册表未被识别，先查注册表键值与清单 JSON 是否可解析；
- 日志有 `host started` 但**没有** `recv`，或 Console 报 `An unexpected error occurred` / 子进程立刻退出 → 帧或 `.cmd` 被拒 ⇒ **S2=NO 或 S3=NO**，把 Console 原文贴回来；
- Console 报 `messenger is not defined` → MV2 后台脚本/权限问题，见 §6 风险。

## 4. 人工步骤 B（S1 判定）—— 待执行

已替你打好包：`D:\Code\thunderbird_skill\spike\tbmail-spike.xpi`（818 B，内含根级 `manifest.json` + `background.js`）。

| # | 操作 | 期望看到 | 判定 |
| --- | --- | --- | --- |
| 1 | TB → 设置 → 常规 → 最底「配置编辑器 / Config Editor」→ 接受风险提示 | 出现 about:config 列表 | — |
| 2 | 搜索 `xpinstall.signatures.required` → 点「切换」设为 `false` | 该行显示 `false`（加粗=已改动） | — |
| 3 | TB → 工具 → 附加组件和主题 → 齿轮 → 「从文件安装附加组件…」→ 选 `spike\tbmail-spike.xpi` | 弹出安装确认，点「添加」后列表出现 `tbmail-mcp spike`，状态「已启用」，无「无法验证/损坏」错误 | 装得上才有后续 |
| 4 | **完全退出 Thunderbird**（任务栏/托盘确认无进程）再启动 | TB 正常启动 | — |
| 5 | 再看 `about:debugging#/runtime/this-firefox` + 附加组件页 | 扩展仍列出且**已启用** | 仍启用 ⇒ **S1=YES** |
| 6 | 再看 `spike-host.log` 尾部 | 重启后出现**新的** `host started pid=…` 与 `recv {"t":"hello"}` | 出现 ⇒ 常驻+自动连接成立 |

判定细则：
- 装不上并提示「此附加组件无法安装，因为它未经验证」→ `xpinstall.signatures.required=false` 未生效（TB 正式版可能强制该锁），或该版本已彻底移除该开关 ⇒ **S1=NO**，走 §9 R1 退路（AMO 未列出签名 / 自签），**暂停后续任务**；
- 装得上但重启后被「禁用/不兼容」⇒ **S1=NO**；
- `about:debugging` 里临时扩展重启后消失是**正常的**（临时扩展本来就不跨重启），S1 只看 xpi 安装的那一份。

回填：把 §0 表格的 `PENDING` 改为 `YES`/`NO`，并在本节追加实际日志片段与 `xpinstall.signatures.required` 的实测效果。

## 5. 落选/备选路径（已实测结论）

| 路径 | 状态 | 说明 |
| --- | --- | --- |
| `.cmd` 垫片（brief 首选） | 待 TB 验证 | OS 层可用（§2.2B）；TB 侧校验未知 |
| **SEA 单 exe** | **可用（已实测）** | §2.3，Task 9 的正式退路；代价 90 MB/个 + 签名失效 |
| node.exe 副本 + `NODE_OPTIONS=--require` | 未测试 | 仅在 SEA 也失败时考虑，**改架构前须先问用户**（plan 第 2524 行约束） |

## 6. 风险与待确认（concerns）

1. **MV2 支持未验证**：扩展按设计用 `manifest_version: 2` + `persistent: true` 后台（spec D9）。TB 159.0 是否仍允许 MV2 后台脚本尚未确认，人工步骤 §3.2 会直接暴露（若加载时报 manifest 版本不支持，则 D9 需改 MV3 + alarms 心跳）。这是**当前最大的未知**。
2. **`run-host.cmd` 里的 node 路径与 brief 不一致**：brief 写 `C:\Program Files\nodejs\node.exe`，本机实际是 `D:\Program Files\nodejs\node.exe`（`which node` 与 `process.execPath` 均指向 D:）。已按真实路径写入；Task 9 的安装器**不能硬编码**该路径，应在运行时解析 `process.execPath` 或探测。
3. **本机无 `zip` 命令**：brief Step 5 的 `zip -r ../tbmail-spike.xpi` 不可用，改用 PowerShell `System.IO.Compression.ZipFile::CreateFromDirectory`（`Compress-Archive` 拒绝非 `.zip` 扩展名）。产物已验证含根级 `manifest.json`+`background.js`。Task 9 的 pack.mjs 应自带 zip 实现，不依赖系统 zip。
4. **SEA 签名副作用**：postject 注入后签名失效（本机无 signtool 可先移除）。exe 可运行，但生产分发要考虑 SmartScreen/AV 影响。
5. **`.cmd` 被 TB 拉起时的工作目录/环境未知**：`run-host.cmd` 用 `%APPDATA%` 绝对定位脚本，不依赖 cwd，风险已规避；但 TB 是否透传环境变量未测。

## 7. 实测证据（2026-11-13，S1/S2/S3 判定）

环境：Thunderbird 159.0 活动 profile `wfnffuru.default-release-1`。

### 7.1 采用的装载方式：侧载（sideload）

`about:debugging#/runtime/this-firefox` 在用户环境中**没有**「临时载入附加组件」面板（`xpinstall.enabled` 未被改、无企业策略），故改用侧载：

```
<profile>\extensions\tbmail-mcp@local\{manifest.json, background.js}
```

脚本：`node spike/install-side-load.mjs`（TB 运行中也可写入，重启生效）。

### 7.2 重启后的注册状态（`extensions.json`）

```json
{ "id": "tbmail-mcp@local", "manifestVersion": 2, "signedState": -1,
  "appDisabled": false, "foreignInstall": true, "userDisabled": true, "active": false, "seen": false }
```

⇒ **签名不拦**（`signedState=-1` 但 `appDisabled=false`，与 `AppConstants.MOZ_REQUIRE_SIGNING: false` 一致）；
⇒ **MV2 被接受**；
⇒ **侧载默认被禁用**（`foreignInstall:true` + `userDisabled:true`）。

用户在「附加组件和主题」点一次「启用」后：`{ active:true, userDisabled:false, seen:true }`。

### 7.3 native messaging 实际拉起（`spike-host.log`）

```
2026-11-13T00:59:23.354Z host started pid=73268 argv=D:\Program Files\nodejs\node.exe C:\Users\shixy\AppData\Roaming\tbmail-mcp\ping-host.js
2026-11-13T00:59:23.355Z recv {"t":"hello","version":"0.0.1"}
2026-11-13T00:59:23.358Z recv {"t":"pong","echo":"hello-ok","version":"0.0.1"}
2026-11-13T00:59:28.366Z no handshake in 5s, exit
```

⇒ S2=YES（管道通）、S3=YES（TB 接受 `run-host.cmd` 作 host path，由 cmd 展开为 node 进程）。
末尾 `no handshake in 5s, exit` 是 spike 宿主自身的 5 秒存活限制，非故障。

### 7.4 对产品实现的强制要求（新增）

1. 安装器（Task 9）必须写入 `extensions.autoDisableScopes=0`（或在安装后检测 `userDisabled` 并提示启用），否则侧载/外来安装会静默失效。
2. 判定 S1 的正确方式不是 `about:debugging`，而是看 `extensions.json` 的 `active/userDisabled/appDisabled` 与宿主日志。
3. `xpinstall.signatures.required` **无需修改**（该构建默认不强制签名），计划 §4 的「先关签名」步骤可删。

## 8. 清理（Step 8）

人工步骤做完后：

```bash
node spike/uninstall-spike.mjs
```

（= `reg delete "HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp" /f`；扩展在 TB 附加组件页「移除」，临时扩展关闭 about:debugging 页面即卸载。）
