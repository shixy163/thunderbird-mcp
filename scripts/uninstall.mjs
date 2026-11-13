#!/usr/bin/env node
/**
 * 卸载 native messaging 宿主。
 *
 * 会删：注册表项（仅当其默认值指向本安装的清单）、native 清单、宿主启动器。
 * 默认**保留** token 与日志（它们是运行记录/凭据，误删后 MCP 客户端要重配）；
 * `--purge` 才删 `~/.tbmail-mcp` 下的 token / 日志。
 *
 * 注册表项被手工改指别处时**默认不删**（那不是我们的安装），只 WARN 并提示用 `--force`。
 *
 * 不删：Thunderbird 里的扩展（它有自己的卸载入口），也不动 TB 的 prefs.js
 * （`extensions.autoDisableScopes` 是你 profile 的偏好，脚本没有资格替你回滚）。
 *
 * 用法：node scripts/uninstall.mjs [--dry-run] [--purge] [--force]
 */
import fs from "node:fs";
import path from "node:path";
import { requireTypeScriptSupport } from "./lib/node-guard.mjs";

// 自检先于任何 `.ts` 导入；`.ts` 一律动态导入（原因见 scripts/lib/node-guard.mjs）。
requireTypeScriptSupport();

const {
  EXTENSION_ID,
  INSTALL_DIR,
  LAUNCHER_FILE,
  LOG_FILE,
  MANIFEST_FILE,
  REGISTRY_KEY,
  STATE_DIR,
  TOKEN_FILE,
  decideRegistryRemoval,
  pickProfile,
} = await import("./lib/tbmail.ts");
const { regDeleteKey, regQueryDefault } = await import("./lib/win.ts");

const flags = new Set(process.argv.slice(2));
const dryRun = flags.has("--dry-run");
const purge = flags.has("--purge");
/** 注册表值不指向本安装清单时，**只有** --force 才删（否则会连带删掉别人的 native host）。 */
const force = flags.has("--force");

const actions = [];
const notes = [];

if (process.platform !== "win32") {
  console.error("本卸载器只支持 Windows（native messaging 走 HKCU 注册表）。");
  process.exit(1);
}

// ---------------------------------------------------------------- 注册表
const registryValue = regQueryDefault(REGISTRY_KEY);
const registryPlan = decideRegistryRemoval(registryValue, MANIFEST_FILE, force);
if (registryPlan.action === "missing") {
  plan("skip", `注册表项不存在：${REGISTRY_KEY}`);
} else if (registryPlan.action === "delete") {
  plan("delete", `注册表项 ${REGISTRY_KEY}（当前 = ${registryValue}）`);
} else {
  plan("keep", `注册表项 ${REGISTRY_KEY}（当前 = ${registryValue}）`);
  notes.push(`${registryPlan.reason}。要连它一起删：node scripts/uninstall.mjs --force`);
}

// ---------------------------------------------------------------- 清单 + 启动器
for (const file of [MANIFEST_FILE, LAUNCHER_FILE]) {
  if (fs.existsSync(file)) plan("delete", file);
  else plan("skip", `不存在：${file}`);
}

// ---------------------------------------------------------------- 状态目录
if (purge) {
  for (const file of [TOKEN_FILE, LOG_FILE, `${LOG_FILE}.1`]) {
    if (fs.existsSync(file)) plan("delete", file);
    else plan("skip", `不存在：${file}`);
  }
  const leftovers = listDir(STATE_DIR).filter(
    (name) => !["token", "bridge.log", "bridge.log.1"].includes(name),
  );
  if (leftovers.length > 0) {
    notes.push(`~/.tbmail-mcp 下还有其它文件未删（不认识的不要替你删）: ${leftovers.join(", ")}`);
  }
} else {
  plan("keep", `${TOKEN_FILE}（保留；加 --purge 才删）`);
  plan("keep", `${LOG_FILE}（保留；加 --purge 才删）`);
}

// ---------------------------------------------------------------- 扩展残留提示
const profile = pickProfile();
const sideloadDir = profile ? path.join(profile.path, "extensions", EXTENSION_ID) : null;
if (sideloadDir && fs.existsSync(sideloadDir)) {
  notes.push(`侧载目录仍存在：${sideloadDir} —— 请先删掉它，或在 Thunderbird「附加组件和主题」里移除扩展（否则 TB 会继续尝试拉起已卸载的宿主）。`);
}
const spikeLeftovers = listDir(INSTALL_DIR).filter((n) => /^(run-host\.cmd|ping-host\.js|spike-host\.log)$/i.test(n));
if (spikeLeftovers.length > 0) {
  notes.push(`spike 残留文件（本脚本不处理，确认不再需要后手工删）：${spikeLeftovers.join(", ")}`);
}

// ---------------------------------------------------------------- 执行
if (dryRun) {
  console.log("DRY-RUN：以下是将要做的动作（未改动任何东西）");
  report();
  process.exit(0);
}

const failures = [];
if (registryPlan.action === "delete") {
  try {
    const deleted = regDeleteKey(REGISTRY_KEY);
    actions.push(`${deleted ? "DELETED" : "SKIP   "} 注册表项 ${REGISTRY_KEY}`);
  } catch (e) {
    failures.push(`删注册表失败: ${String(e.message ?? e)}`);
  }
} else if (registryPlan.action === "keep") {
  actions.push(`KEPT    注册表项 ${REGISTRY_KEY}（值不属于本安装，未删）`);
}
for (const file of [MANIFEST_FILE, LAUNCHER_FILE]) {
  if (!fs.existsSync(file)) continue;
  try {
    fs.rmSync(file, { force: true });
    actions.push(`DELETED ${file}`);
  } catch (e) {
    failures.push(`删文件失败 ${file}: ${String(e.message ?? e)}`);
  }
}
if (purge) {
  for (const file of [TOKEN_FILE, LOG_FILE, `${LOG_FILE}.1`]) {
    if (!fs.existsSync(file)) continue;
    try {
      fs.rmSync(file, { force: true });
      actions.push(`DELETED ${file}`);
    } catch (e) {
      failures.push(`删文件失败 ${file}: ${String(e.message ?? e)}`);
    }
  }
  // 目录空了才顺手删，非空就留着（里面有别的东西就不是我们能决定的了）
  if (listDir(STATE_DIR).length === 0) {
    try {
      fs.rmdirSync(STATE_DIR);
      actions.push(`DELETED ${STATE_DIR}`);
    } catch {
      /* 删不掉不是错误 */
    }
  }
}

report();
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL  ${f}`);
  process.exit(1);
}
console.log("\n卸载完成（Thunderbird 里的扩展请在其「附加组件和主题」页面移除）。");
process.exit(0);

// ---------------------------------------------------------------- helpers

function plan(kind, text) {
  actions.push(`${kind.toUpperCase().padEnd(7)} ${text}`);
}

function report() {
  for (const a of actions) console.log(`  ${a}`);
  if (notes.length > 0) {
    console.log("\n注意：");
    for (const n of notes) console.log(`  - ${n}`);
  }
  if (dryRun) console.log("\n确认真要删除后，去掉 --dry-run 重跑。");
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
