#!/usr/bin/env node
/**
 * 安装 native messaging 宿主（一次性全局配置改动，会写 HKCU 注册表）。
 *
 * 做的事：
 *   1. 生成/校验 token（`~/.tbmail-mcp/token`，内容含 `Bearer ` 前缀）
 *   2. 写宿主启动器 `%APPDATA%\tbmail-mcp\tbmail-mcp.cmd`（node 路径取 process.execPath，不硬编码盘符）
 *   3. 写 native 清单 `%APPDATA%\tbmail-mcp\local.tbmail.mcp.json`
 *   4. 写注册表 `HKCU\Software\Mozilla\NativeMessagingHosts\local.tbmail.mcp`
 *   5. TB 未运行时写 `extensions.autoDisableScopes=0`（侧载扩展默认被禁用，不放开就是「装了但没生效」）
 *   6. 可选 `--sideload`：把 extension/ 拷进 profile（本机没有 about:debugging 临时载入面板时的可用路径）
 *
 * 不碰 `xpinstall.signatures.required`：TB 159 的 MOZ_REQUIRE_SIGNING=false，实测未签名扩展
 * 的 signedState=-1 但 appDisabled=false，重启后仍常驻，改那个开关只会引入无谓风险。
 *
 * 用法：node scripts/install.mjs [--dry-run] [--sideload] [--skip-prefs]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireTypeScriptSupport } from "./lib/node-guard.mjs";

// 自检必须跑在任何 `.ts` 导入之前（静态 import 会先于模块体求值，在旧 Node 上直接抛错），
// 所以下面一律用 await import —— 见 scripts/lib/node-guard.mjs 顶部说明。
requireTypeScriptSupport();

const { ensureToken } = await import("../src/bridge/token.ts");
const {
  DEFAULT_PORT,
  EXTENSION_ID,
  INSTALL_DIR,
  LAUNCHER_FILE,
  LOG_FILE,
  MANIFEST_FILE,
  REGISTRY_KEY,
  TOKEN_FILE,
  applyPref,
  pickProfile,
  readPrefValue,
  readTextIfExists,
} = await import("./lib/tbmail.ts");
const { detectThunderbird, regQueryDefault, regSetDefault } = await import("./lib/win.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const flags = new Set(process.argv.slice(2));
const dryRun = flags.has("--dry-run");
const wantSideload = flags.has("--sideload");
const skipPrefs = flags.has("--skip-prefs");

const BUNDLE = path.join(root, "dist", "bridge.cjs");
const PREFS_FILE_NAME = "prefs.js";
const AUTO_DISABLE_PREF = "extensions.autoDisableScopes";
/** token 文件内容 = `Bearer ` + 裸 token；打印长度时要把两者分开说，免得用户以为是文件长度。 */
const BEARER_PREFIX = "Bearer ";

const failures = [];
const warnings = [];

main();

function main() {
  if (process.platform !== "win32") {
    // native messaging 在 Windows 上靠注册表；其它平台的安装方式是另一件事，明确拒绝而不是假装成功
    die("本安装器只支持 Windows（注册表 + %APPDATA% 布局）。");
  }

  step(`仓库: ${root}${dryRun ? "（dry-run：只打印，不写任何东西）" : ""}`);

  // ---- 前置：产物必须已经打出来
  if (!fs.existsSync(BUNDLE)) {
    die(
      `缺少 ${rel(BUNDLE)}。先运行: npm run pack\n` +
        `（宿主 bundle 由 esbuild 产出，安装器不负责编译，避免在全局配置脚本里夹带构建失败）`,
    );
  }
  const nodePath = process.execPath;
  step(`node:   ${nodePath}`);
  step(`bundle: ${rel(BUNDLE)}`);

  // ---- 1. token
  const tokenExisted = fs.existsSync(TOKEN_FILE);
  if (dryRun) {
    info("TOKEN", tokenExisted ? `已存在，将复用: ${TOKEN_FILE}` : `将生成: ${TOKEN_FILE}`);
  } else {
    const token = ensureToken();
    // 打印的是裸 token 长度；文件里还有 `Bearer ` 前缀（+7），两者别混
    info(
      "TOKEN",
      `${tokenExisted ? "已存在，复用" : "已生成"}（内容不打印）: ${TOKEN_FILE}（token ${token.length} 字符，文件含 "Bearer " 前缀共 ${token.length + BEARER_PREFIX.length} 字符）`,
    );
  }

  // ---- 2/3. 启动器 + 清单
  writeLauncher(nodePath);
  writeManifest();

  // ---- 4. 注册表
  writeRegistry();

  // ---- 5. autoDisableScopes
  const profile = pickProfile();
  if (!profile) {
    warnings.push("找不到 Thunderbird profile，未处理 extensions.autoDisableScopes；扩展装好后若显示「已禁用」需手动点一次启用。");
    info("PREFS", "找不到 profile（检查 %APPDATA%\\Thunderbird\\profiles.ini）");
  } else {
    step(`profile: ${profile.path}  ← ${profile.source}`);
    handlePrefs(profile.path);
  }

  // ---- 6. 可选侧载
  if (wantSideload) {
    if (!profile) failures.push("--sideload 需要 profile，但没找到。");
    else sideload(profile.path);
  }

  printNextSteps(profile?.path ?? null);
  finish();
}

// ---------------------------------------------------------------- 启动器/清单/注册表

function writeLauncher(nodePath) {
  // 用 @echo off：native messaging 的 stdout 是帧通道，cmd 自身多写一个字节都会毁掉协议
  const content = [
    "@echo off",
    `"${nodePath}" "${BUNDLE}" --port ${DEFAULT_PORT} --token-file "${TOKEN_FILE}" --log-file "${LOG_FILE}"`,
    "",
  ].join("\r\n");

  if (dryRun) {
    info("LAUNCHER", `将写入 ${LAUNCHER_FILE}`);
    console.log(indent(content));
    return;
  }
  fs.mkdirSync(INSTALL_DIR, { recursive: true });
  fs.writeFileSync(LAUNCHER_FILE, content, "utf8"); // Node 原样写，content 自带 CRLF
  info("LAUNCHER", LAUNCHER_FILE);
}

function writeManifest() {
  const manifest = {
    name: "local.tbmail.mcp",
    description: "Thunderbird MCP bridge",
    path: LAUNCHER_FILE,
    type: "stdio",
    allowed_extensions: [EXTENSION_ID],
  };
  if (dryRun) {
    info("MANIFEST", `将写入 ${MANIFEST_FILE}`);
    console.log(indent(JSON.stringify(manifest, null, 2)));
    return;
  }
  fs.mkdirSync(INSTALL_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  info("MANIFEST", MANIFEST_FILE);
}

function writeRegistry() {
  const previous = regQueryDefault(REGISTRY_KEY);
  if (previous === MANIFEST_FILE) {
    info("REGISTRY", `已指向正确路径: ${previous}`);
    return;
  }
  if (dryRun) {
    info("REGISTRY", `将写入 ${REGISTRY_KEY} = ${MANIFEST_FILE}`);
    if (previous) info("REGISTRY", `（覆盖旧值: ${previous}）`);
    return;
  }
  try {
    regSetDefault(REGISTRY_KEY, MANIFEST_FILE);
    info("REGISTRY", `${REGISTRY_KEY} = ${MANIFEST_FILE}`);
  } catch (e) {
    failures.push(`写注册表失败: ${String(e.message ?? e)}`);
    return;
  }
  if (previous) {
    info("REGISTRY", `已覆盖旧值: ${previous}`);
    if (/run-host\.cmd|ping-host\.js|spike/i.test(previous)) {
      warnings.push("旧注册表指向 spike 的启动器，已被覆盖。若「附加组件和主题」里还有 tbmail-mcp spike，请移除它，避免两个扩展抢同一个 native host。");
    }
  }
}

// ---------------------------------------------------------------- prefs

function handlePrefs(profilePath) {
  const prefsFile = path.join(profilePath, PREFS_FILE_NAME);
  const text = readTextIfExists(prefsFile) ?? "";
  const current = readPrefValue(text, AUTO_DISABLE_PREF);

  if (current === "0") {
    info("PREFS", `${AUTO_DISABLE_PREF} 已是 0`);
    return;
  }
  if (skipPrefs) {
    info("PREFS", `--skip-prefs：未改动（当前 ${current ?? "未设置（默认 15）"}）`);
    return;
  }

  const userJs = readTextIfExists(path.join(profilePath, "user.js")) ?? "";
  const userJsValue = readPrefValue(userJs, AUTO_DISABLE_PREF);
  if (userJsValue !== null && userJsValue !== "0") {
    warnings.push(
      `profile 的 user.js 里 ${AUTO_DISABLE_PREF}=${userJsValue}（user.js 优先于 prefs.js），脚本不改 user.js；请手工改为 0，或每次重启后到附加组件页点一次启用。`,
    );
    info("PREFS", `user.js 已设置 ${AUTO_DISABLE_PREF}=${userJsValue}，跳过 prefs.js`);
    return;
  }

  const process_ = detectThunderbird();
  if (process_ !== "stopped") {
    const why = process_ === "running" ? "Thunderbird 正在运行" : "无法确认 Thunderbird 是否在运行（tasklist 探测失败）";
    warnings.push(
      `${why}，未改 prefs.js（TB 退出时会整文件重写，此刻写入会被静默覆盖）。` +
        `\n         → 完全退出 Thunderbird 后重跑 node scripts/install.mjs，或重启后到「附加组件和主题」点一次「启用」。`,
    );
    info("PREFS", `跳过（${why}），当前 ${AUTO_DISABLE_PREF}=${current ?? "未设置（默认 15）"}`);
    return;
  }

  const edited = applyPref(text, AUTO_DISABLE_PREF, 0);
  if (dryRun) {
    info("PREFS", `将把 ${AUTO_DISABLE_PREF} 从 ${edited.previous ?? "默认 15"} 改为 0: ${prefsFile}`);
    return;
  }
  try {
    fs.writeFileSync(prefsFile, edited.text, "utf8");
    info("PREFS", `${AUTO_DISABLE_PREF}: ${edited.previous ?? "默认 15"} → 0  (${prefsFile})`);
  } catch (e) {
    failures.push(`写 prefs.js 失败: ${String(e.message ?? e)}`);
  }
}

// ---------------------------------------------------------------- 侧载

function sideload(profilePath) {
  const src = path.join(root, "extension");
  const dst = path.join(profilePath, "extensions", EXTENSION_ID);
  const files = collect(src);
  if (dryRun) {
    info("SIDELOAD", `将把 ${files.length} 个文件复制到 ${dst}`);
    return;
  }
  try {
    fs.rmSync(dst, { recursive: true, force: true });
    for (const file of files) {
      const target = path.join(dst, ...file.rel.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file.from, target);
    }
    info("SIDELOAD", `${files.length} 个文件 → ${dst}（重启 Thunderbird 后生效）`);
    warnings.push(
      "侧载扩展在 TB 侧是 foreignInstall，默认 userDisabled=true。重启后若「附加组件和主题」显示「已禁用」，点一次「启用」即可（之后不会再被禁用）。",
    );
  } catch (e) {
    failures.push(`侧载失败: ${String(e.message ?? e)}`);
  }
}

function collect(dir, prefix = "") {
  const out = [];
  for (const dirent of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    if (dirent.name.startsWith(".")) continue;
    const rel = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
    if (dirent.isDirectory()) out.push(...collect(dir, rel));
    else if (dirent.isFile()) out.push({ rel, from: path.join(dir, ...rel.split("/")) });
  }
  return out;
}

// ---------------------------------------------------------------- 输出

function printNextSteps(profilePath) {
  const tokenPathForShell = TOKEN_FILE.replace(/\\/g, "/");
  console.log("");
  console.log("下一步：");
  console.log("  1) 在 Thunderbird 里启用扩展（任选其一）");
  console.log("     a) 附加组件和主题 → 齿轮 → 从文件安装附加组件 → dist/tbmail-mcp.xpi");
  console.log(`     b) 本脚本加 --sideload（复制到 ${profilePath ?? "<profile>"}\\extensions\\${EXTENSION_ID}，重启后生效）`);
  console.log("     ⚠ 侧载/外来安装默认是「已禁用」状态，重启后需点一次「启用」。");
  console.log("  2) 给 pi 配置 MCP 服务（token 文件里已含 Bearer 前缀，直接当 Authorization 值）");
  console.log(`     pi mcp add thunderbird --url http://127.0.0.1:8765/mcp --header "Authorization=!cat ${tokenPathForShell}"`);
  console.log("     （cmd.exe 下把 `!cat <路径>` 换成 `!type C:\\...\\token`）");
  console.log("  3) 重启 Thunderbird，然后体检：node scripts/check.mjs");
  console.log("");
  console.log("说明：宿主的端口/日志/token 都写在启动器里，改代码后需重跑 npm run pack + 本脚本。");
}

function step(msg) {
  console.log(`[install] ${msg}`);
}

function info(kind, msg) {
  console.log(`  ${kind.padEnd(9)} ${msg}`);
}

function indent(text) {
  return text
    .split(/\r?\n/)
    .map((l) => `             ${l}`)
    .join("\n");
}

function rel(p) {
  const r = path.relative(root, p);
  return r.startsWith("..") ? p : r.replace(/\\/g, "/") || p;
}

function die(msg) {
  console.error(`FAIL  ${msg}`);
  process.exit(1);
}

function finish() {
  for (const w of warnings) console.log(`\nWARN  ${w}`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`\nFAIL  ${f}`);
    console.log("");
    process.exit(1);
  }
  console.log(`\n${dryRun ? "DRY-RUN 完成（未改动）" : "安装完成"}`);
}
