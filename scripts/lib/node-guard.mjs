/**
 * Node 能力自检：入口脚本必须**先过这一关**，再 import 任何 `.ts`。
 *
 * 为什么是普通 `.mjs` 而不是 `.ts`：本模块的职责就是在「type-stripping 不可用」的环境里
 * 也能被执行到。它自己不能依赖任何 `.ts`，也不能依赖 TS 语法。
 *
 * 为什么入口脚本用 `await import("...ts")` 而不是静态 import：
 * ESM 的静态导入在**模块体求值之前**完成解析/链接，Node 22.6~23.5 未加
 * `--experimental-strip-types` 时，静态 `import "./lib/tbmail.ts"` 会直接抛
 * ERR_UNKNOWN_FILE_EXTENSION —— 写在文件顶部的检查代码根本没机会运行。
 * 只有把 `.ts` 的导入推迟到自检之后再动态进行，这条防线才对「用户手敲 node scripts/x.mjs」生效。
 */

export const MIN_NODE_MAJOR = 24; // type-stripping 默认开启
export const MIN_FLAG_VERSION = "22.6.0"; // 需要 --experimental-strip-types
const STRIP_FLAG = "--experimental-strip-types";

/**
 * 判定当前运行时能否直接加载 `.ts`。纯函数：所有输入都来自参数，便于单测。
 *
 * @param {object} [input]
 * @param {{typescript?: string | false}} [input.features] 默认 process.features
 * @param {string} [input.version] 默认 process.versions.node
 * @param {readonly string[]} [input.execArgv] 默认 process.execArgv
 * @param {string} [input.nodeOptions] 默认 process.env.NODE_OPTIONS（execArgv 里看不到它）
 * @param {string} [input.script] 当前脚本路径，用于把指引里的示例命令写成真实脚本名
 * @returns {{ok: boolean, mode: string | false, version: string, reason: string, guidance: string}}
 */
export function checkTypeScriptSupport(input = {}) {
  const features = input.features ?? process.features;
  const version = input.version ?? process.versions.node;
  const execArgv = input.execArgv ?? process.execArgv ?? [];
  const nodeOptions = input.nodeOptions ?? process.env.NODE_OPTIONS ?? "";
  const example = scriptExample(input.script);

  // "strip" = Node 24 默认 / 22.6+ 带 flag；"transform" = 额外支持 enum 等（同样够用）
  const mode = features?.typescript ?? false;
  if (mode === "strip" || mode === "transform") {
    return { ok: true, mode, version, reason: `type-stripping 已启用（${mode}）`, guidance: "" };
  }

  const flagGiven = execArgv.some(isStripFlag) || nodeOptions.split(/\s+/).some(isStripFlag);
  const flagSupported = versionAtLeast(version, 22, 6);
  if (flagGiven && flagSupported) {
    return {
      ok: true,
      mode,
      version,
      reason: `通过 ${STRIP_FLAG} 启用（该 Node 版本不暴露 process.features.typescript）`,
      guidance: "",
    };
  }

  return {
    ok: false,
    mode,
    version,
    reason: `当前 Node ${version} 未启用 type-stripping（process.features.typescript = ${String(mode)}）`,
    guidance: buildGuidance(version, mode, flagGiven, flagSupported, example),
  };
}

/**
 * 自检 + 失败即退出。只在这里碰 console/process.exit，纯判定留给 checkTypeScriptSupport。
 *
 * @param {Parameters<typeof checkTypeScriptSupport>[0]} [input]
 */
export function requireTypeScriptSupport(input = {}) {
  const script = input.script ?? process.argv[1] ?? "scripts/install.mjs";
  const result = checkTypeScriptSupport({ ...input, script });
  if (result.ok) return result;

  console.error("FAIL  当前 Node 无法直接运行本脚本：需要 Node ≥ 24，或 Node ≥ 22.6 加 --experimental-strip-types。\n");
  console.error(`  ${result.reason}`);
  console.error(
    "  本仓库的脚本入口直接 import `.ts`（复用 src/ 与 scripts/lib/ 的类型化实现），依赖 Node 原生 type-stripping。\n",
  );
  console.error(`  ${result.guidance.split("\n").join("\n  ")}`);
  console.error(`\n  你刚运行的是: node ${script}`);
  process.exit(1);
}

function isStripFlag(arg) {
  return arg === STRIP_FLAG || arg.startsWith(`${STRIP_FLAG}=`);
}

/** 版本号不可解析时按「满足」处理：用户已经显式给了 flag，不该因为解析失败再拦一道。 */
function versionAtLeast(version, major, minor) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version ?? ""));
  if (!m) return true;
  const gotMajor = Number(m[1]);
  const gotMinor = Number(m[2]);
  return gotMajor > major || (gotMajor === major && gotMinor >= minor);
}

function buildGuidance(version, mode, flagGiven, flagSupported, example) {
  const lines = [];
  if (flagGiven && !flagSupported) {
    lines.push(
      `Node ${version} 太旧：--experimental-strip-types 从 Node 22.6 起才存在，旧版本加了也跑不起来。`,
    );
  }
  lines.push(`方案一（推荐）：升级到 Node ≥ ${MIN_NODE_MAJOR}，type-stripping 默认开启，不需要任何参数。`);
  lines.push(`方案二：Node ≥ 22.6 加参数运行，例如 node --experimental-strip-types ${example}`);
  lines.push(
    "方案三：用 package.json 里已带该参数的 npm script（install-bridge / uninstall-bridge / check / pack / xpi）。",
  );
  if (mode === false && flagGiven) {
    lines.push(
      `注意：已检测到 ${STRIP_FLAG} 参数，但运行时报告 type-stripping 不可用 —— 请确认参数写在 node 之后、脚本之前。`,
    );
  }
  return lines.join("\n");
}

/** `D:\repo\scripts\check.mjs` → `scripts/check.mjs`；无法识别时回退到通用的 install 示例。 */
function scriptExample(script) {
  const raw = String(script ?? "").trim().replace(/\\/g, "/");
  if (raw === "") return "scripts/install.mjs";
  const base = raw.slice(raw.lastIndexOf("/") + 1);
  return base.endsWith(".mjs") ? `scripts/${base}` : raw;
}
