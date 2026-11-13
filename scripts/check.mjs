#!/usr/bin/env node
/**
 * 体检：逐项 OK/FAIL。任一 FAIL ⇒ 退出码 1（可直接接进脚本/CI）。
 *
 * 检查的是「整条链路」而不是单个文件：
 *   token → 注册表 → native 清单 → 启动器 → node/bundle → 端口 → 扩展连接 → 扩展是否被禁用
 * 链路任一环断掉都会表现为「MCP 工具全部 THUNDERBIRD_NOT_CONNECTED」，
 * 所以必须逐环报出来，不能只报最后一环。
 *
 * 用法：node scripts/check.mjs [--profile <profile 目录>]
 *   --profile 用于多 profile 机器/自动化验证时钉死要检查的 profile（默认自动挑选）
 */
import fs from "node:fs";
import { requireTypeScriptSupport } from "./lib/node-guard.mjs";

// 自检先于任何 `.ts` 导入；`.ts` 一律动态导入（原因见 scripts/lib/node-guard.mjs）。
requireTypeScriptSupport();

const { readToken } = await import("../src/bridge/token.ts");
const {
  DEFAULT_PORT,
  EXTENSION_ID,
  LOG_FILE,
  MANIFEST_FILE,
  REGISTRY_KEY,
  TOKEN_FILE,
  pickProfile,
  parseLauncherPaths,
  readExtensionState,
  readTextIfExists,
} = await import("./lib/tbmail.ts");
const { detectThunderbird, regQueryDefault } = await import("./lib/win.ts");

const results = [];
const hints = [];

const argv = process.argv.slice(2);
const profileArgIndex = argv.findIndex((a) => a === "--profile");
const forcedProfile = profileArgIndex >= 0 ? argv[profileArgIndex + 1] : undefined;
if (profileArgIndex >= 0 && !forcedProfile) {
  console.error("--profile 缺少取值");
  process.exit(2);
}

const mark = (name, ok, detail = "") => results.push({ name, ok, detail });

// ---------------------------------------------------------------- token
let tokenOk = false;
try {
  const token = readToken(TOKEN_FILE);
  tokenOk = true;
  // token.length 是裸 token（43）；文件里还有一个 `Bearer ` 前缀，别把两个数混成一个「文件长度」
  mark(
    "token 文件存在且格式合法",
    true,
    `${TOKEN_FILE}（token ${token.length} 字符，文件含 "Bearer " 前缀共 ${token.length + "Bearer ".length} 字符）`,
  );
} catch (e) {
  mark("token 文件存在且格式合法", false, `${TOKEN_FILE} —— ${String(e.message ?? e)}`);
  hints.push(`token 缺失或不合法：重跑 node scripts/install.mjs 会生成新的（内容含 Bearer 前缀）。`);
}

// ---------------------------------------------------------------- 注册表
const registryValue = regQueryDefault(REGISTRY_KEY);
if (registryValue === null) {
  mark("注册表项存在", false, `${REGISTRY_KEY} 不存在`);
} else if (registryValue !== MANIFEST_FILE) {
  mark("注册表项指向正确清单", false, `当前 ${registryValue}，应为 ${MANIFEST_FILE}`);
} else {
  mark("注册表项指向正确清单", true, registryValue);
}
if (registryValue === null) hints.push(`注册表缺失：node scripts/install.mjs（或 TB 无管理员权限也要以普通用户写 HKCU）。`);

// ---------------------------------------------------------------- 清单
let manifest = null;
const manifestText = readTextIfExists(MANIFEST_FILE);
if (manifestText === undefined) {
  mark("native 清单存在且可解析", false, `${MANIFEST_FILE} 不存在`);
  hints.push("清单缺失：重跑 node scripts/install.mjs。");
} else {
  try {
    manifest = JSON.parse(manifestText);
    mark("native 清单存在且可解析", true, MANIFEST_FILE);
  } catch (e) {
    mark("native 清单存在且可解析", false, `${MANIFEST_FILE} —— JSON 解析失败: ${String(e.message ?? e)}`);
  }
}

if (manifest !== null) {
  const allowed = Array.isArray(manifest.allowed_extensions) ? manifest.allowed_extensions : [];
  mark(
    `allowed_extensions 含 ${EXTENSION_ID}`,
    allowed.includes(EXTENSION_ID),
    allowed.length > 0 ? allowed.join(", ") : "（空）",
  );

  const hostPath = typeof manifest.path === "string" ? manifest.path : "";
  mark("清单 path 指向存在的启动器", hostPath !== "" && fs.existsSync(hostPath), hostPath || "（缺失）");

  if (hostPath !== "" && fs.existsSync(hostPath)) {
    const [nodePath, entry] = parseLauncherPaths(fs.readFileSync(hostPath, "utf8"));
    const nodeOk = Boolean(nodePath && fs.existsSync(nodePath));
    const entryOk = Boolean(entry && fs.existsSync(entry));
    mark("启动器的 node 可执行存在", nodeOk, nodePath ?? "（未能从启动器解析出 node 路径）");
    mark("启动器的 bundle 存在", entryOk, entry ?? "（未能解析出入口脚本）");
    if (!entryOk) hints.push("bundle 缺失或被移动：npm run pack 后重跑 node scripts/install.mjs（启动器里记的是绝对路径）。");
  }
}

// ---------------------------------------------------------------- 端口 / 健康
const healthUrl = `http://127.0.0.1:${DEFAULT_PORT}/healthz`;
let portAlive = false;
let health = null;
let fetchError = null;
try {
  const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2500) });
  portAlive = true;
  if (!res.ok) fetchError = `HTTP ${res.status}`;
  else {
    try {
      health = await res.json();
    } catch {
      fetchError = "响应不是 JSON";
    }
  }
} catch (e) {
  fetchError = describeFetchError(e);
}
mark(
  `MCP 端口 ${DEFAULT_PORT} 可连`,
  portAlive,
  portAlive ? healthUrl : `${fetchError} —— 宿主未运行：Thunderbird 没开，或扩展未启用（宿主由 TB 拉起）`,
);
if (!portAlive) {
  hints.push(
    `端口不可连：先确认 Thunderbird 在运行、扩展已「启用」，再看 ${LOG_FILE} 尾部有没有 \`http listening\`。`,
  );
}

if (!portAlive) {
  mark("扩展已连接（/healthz connected）", false, "跳过：端口不可连");
} else if (health === null) {
  mark("扩展已连接（/healthz connected）", false, fetchError ?? "未能读取 /healthz");
} else {
  const connected = health.connected === true;
  mark("扩展已连接（/healthz connected）", connected, `connected=${String(health.connected)}`);
  if (!connected) hints.push("宿主在跑但扩展未连上：看 Thunderbird 的浏览器控制台日志（附加组件 → 检查）与 bridge.log 的 `extension connected`。");
}

// ---------------------------------------------------------------- 扩展状态
const tbState = detectThunderbird();
const profile = forcedProfile ? { path: forcedProfile, source: "--profile 指定" } : pickProfile();
if (!profile) {
  mark("扩展已注册且启用", false, "找不到 Thunderbird profile（%APPDATA%\\Thunderbird\\profiles.ini）");
  hints.push("找不到 profile：确认 Thunderbird 至少启动过一次。");
} else {
  const state = readExtensionState(profile.path);
  const where = profile.path;
  if (state.error && !state.found) {
    mark("扩展已注册且启用", false, `${where} —— ${state.error}`);
  } else if (!state.found) {
    mark("扩展已注册且启用", false, `${where} 的 extensions.json 里没有 ${EXTENSION_ID}（扩展未安装）`);
    hints.push("扩展未安装：node scripts/install.mjs --sideload，或在附加组件页「从文件安装」dist/tbmail-mcp.xpi。");
  } else if (state.appDisabled) {
    mark("扩展已注册且启用", false, `扩展被应用禁用（appDisabled=true，通常是不兼容或签名问题）`);
  } else if (state.userDisabled) {
    mark(
      "扩展已注册且启用",
      false,
      `扩展被用户禁用（userDisabled=true，侧载/外来安装的默认状态；${where}）`,
    );
    hints.push("到「附加组件和主题」点一次「启用」。想以后都不再被禁用：完全退出 TB 后重跑 node scripts/install.mjs。");
  } else {
    const label = `v${state.version ?? "?"}${state.name ? `「${state.name}」` : ""}`;
    const suffix = state.active ? `${label} 已激活` : `${label} 已启用但未激活（TB 未运行或尚未加载完）`;
    mark("扩展已注册且启用", true, `${suffix}${state.sideloadDir ? "，侧载目录存在" : ""}${tbState === "running" ? "" : "，TB 未运行"}`);

    // 版本对不上意味着 TB 里跑的是旧构建（改了 extension/ 却忘了重新侧载/装 xpi），
    // 这种「体检全绿但行为不一致」最难查，必须单独判一项。
    const repoVersion = repoExtensionVersion();
    if (repoVersion !== null && state.version !== null) {
      mark(
        "扩展版本与仓库一致",
        state.version === repoVersion,
        state.version === repoVersion
          ? `v${state.version}`
          : `已注册 v${state.version}${state.name ? `「${state.name}」` : ""}，仓库当前 v${repoVersion} —— 需重新侧载或安装 dist/tbmail-mcp.xpi`,
      );
      if (state.version !== repoVersion) hints.push("扩展版本不一致：node scripts/install.mjs --sideload（或重新从 dist/tbmail-mcp.xpi 安装）后重启 TB。");
    }
  }
}

// ---------------------------------------------------------------- 输出
const width = Math.max(...results.map((r) => displayWidth(r.name)));
for (const r of results) {
  console.log(`${r.ok ? "OK  " : "FAIL"} ${padWidth(r.name, width)}${r.detail ? `  — ${r.detail}` : ""}`);
}

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(`合计 ${results.length} 项：${results.length - failed.length} OK / ${failed.length} FAIL`);

if (failed.length > 0) {
  const unique = [...new Set(hints)];
  if (unique.length > 0) {
    console.log("\n下一步建议：");
    for (const h of unique) console.log(`  - ${h}`);
  }
  console.log(`\n排查手册: docs/troubleshooting.md`);
  process.exit(1);
}
console.log("链路完整：MCP 客户端可以连 http://127.0.0.1:8765/mcp");
process.exit(0);

// ---------------------------------------------------------------- helpers

/** 终端里中日韩字符占 2 列；用 length 对齐会让中文项整体错位。 */
function displayWidth(s) {
  let width = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function padWidth(s, width) {
  return s + " ".repeat(Math.max(0, width - displayWidth(s)));
}

function repoExtensionVersion() {
  let text;
  try {
    text = fs.readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8");
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(text).version;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

function describeFetchError(e) {
  const cause = e?.cause ?? {};
  const code = cause.code ?? e?.code;
  if (code === "ECONNREFUSED") return "ECONNREFUSED（端口未监听）";
  if (code === "ETIMEDOUT" || e?.name === "TimeoutError" || e?.name === "AbortError") return "连接超时";
  return String(cause.message ?? e?.message ?? e);
}
