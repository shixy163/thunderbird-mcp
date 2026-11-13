#!/usr/bin/env node
/**
 * 打包产物（不改任何源码）：
 *   dist/bridge.mjs        真正的桥 bundle（esbuild，platform=node，format=esm）
 *   dist/bridge.cjs        CJS 引导入口，`.cmd` 启动器调它
 *   dist/stdio.mjs         stdio 入口 bundle（给只支持 stdio 的 MCP 客户端用的纯转发器）
 *   dist/stdio.cjs         CJS 引导入口，客户端配置里直接 `command: node`
 *   dist/tbmail-mcp-<ver>.xpi / dist/tbmail-mcp.xpi   扩展包（根目录带 manifest.json）
 *
 * 为什么不是「CJS 单文件」：src/bridge/main.ts 用了顶层 await（等 startHttp 解析），
 * esbuild 的 cjs 输出格式不支持 TLA，会直接报错。改输出格式属于 src 的改动范围，
 * 因此 bundle 走 ESM，再补一个 3 行的 CJS 引导文件，让宿主入口仍是 `bridge.cjs`。
 * stdio 入口同款处理（同样可能有顶层 await）。
 *
 * 注意：CJS 引导里的动态 `import()` 不认 bundle 的「直接执行判断」（process.argv[1]
 * 指向 .cjs 而不是 .mjs），所以 src/stdio/main.ts 的入口判断同时接受这两个文件名。
 *
 * 用法：
 *   node scripts/pack.mjs                # bundle + xpi
 *   node scripts/pack.mjs --xpi-only     # 只重打 xpi（改扩展侧代码时用）
 *   node scripts/pack.mjs --skip-xpi     # 只打宿主与 stdio 入口
 */
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireTypeScriptSupport } from "./lib/node-guard.mjs";

// 自检先于任何 `.ts` 导入（esbuild 是普通 JS 包，不在此限，但排在后面能更快失败）
requireTypeScriptSupport();

const { build } = await import("esbuild");
const { buildZip, collectFiles } = await import("./lib/zip.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const flags = new Set(process.argv.slice(2));

const xpiOnly = flags.has("--xpi-only");
const skipXpi = flags.has("--skip-xpi");
// xpi 的版本号取扩展自己的 manifest，而不是包根的 package.json（两者语义不同）
const version = JSON.parse(fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8")).version;

fs.mkdirSync(dist, { recursive: true });

if (!xpiOnly) {
  await bundle("bridge", path.join(root, "src", "bridge", "main.ts"));
  await bundle("stdio", path.join(root, "src", "stdio", "main.ts"));
}

const xpi = skipXpi ? null : packXpi();
report(xpi);

// ---------------------------------------------------------------- entries

/** ESM bundle + CJS 引导，让客户端两种入口都能用。 */
async function bundle(name, entry) {
  const outfile = path.join(dist, `${name}.mjs`);
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    // sourcemap 会让分发体积翻倍且暴露路径；本机自用不需要
    sourcemap: false,
    logLevel: "warning",
  });
  console.log(`OK   ${name} bundle  ${rel(outfile)}  ${size(outfile)}`);
  writeCjsShim(name);
}

function writeCjsShim(name) {
  const shim = path.join(dist, `${name}.cjs`);
  const content = `// 由 scripts/pack.mjs 生成，请勿手改。
// bundle 是 ESM（入口用了顶层 await，CJS 无法表达），这里做 CJS 入口转发。
import("./${name}.mjs").catch((e) => {
  console.error("[tbmail] ${name} 启动失败:", e);
  process.exit(1);
});
`;
  fs.writeFileSync(shim, content, "utf8");
  console.log(`OK   cjs 入口     ${rel(shim)}  ${size(shim)}`);
}

// ---------------------------------------------------------------- xpi

function packXpi() {
  const sourceDir = path.join(root, "extension");
  const files = collectFiles(sourceDir);
  if (!files.some((f) => f.name === "manifest.json")) {
    fail(`extension/ 下没有 manifest.json，拒绝产出无法安装的 xpi`);
  }

  const entries = files.map((f) => ({ name: f.name, data: fs.readFileSync(f.path) }));
  const zip = buildZip(entries);

  const versioned = path.join(dist, `tbmail-mcp-${version}.xpi`);
  const stable = path.join(dist, "tbmail-mcp.xpi");
  fs.writeFileSync(versioned, zip);
  fs.copyFileSync(versioned, stable);

  console.log(`OK   xpi          ${rel(stable)}  ${size(stable)}  (${files.length} 个文件)`);
  console.log(`     ${files.map((f) => f.name).join(", ")}`);
  verifyXpi(stable, files.map((f) => f.name));
  return stable;
}

/**
 * 用系统自带解压（独立实现）把 xpi 解到临时目录，确认「能被真实解压器读懂」且根级有 manifest.json。
 * 自己写的 zip 自己读回去不算验证。
 */
function verifyXpi(file, expected) {
  if (process.platform !== "win32") {
    console.log("SKIP xpi 解压校验（非 Windows，未找到可用的独立解压器）");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-xpi-"));
  const script = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    `[System.IO.Compression.ZipFile]::ExtractToDirectory('${psQuote(file)}', '${psQuote(tmp)}')`,
  ].join("; ");
  try {
    execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    fail(`xpi 无法被系统解压器读出：${String(e.message ?? e)}`);
  }
  const missing = expected.filter((name) => !fs.existsSync(path.join(tmp, ...name.split("/"))));
  if (missing.length > 0) fail(`xpi 解压后缺少文件：${missing.join(", ")}`);
  if (!fs.existsSync(path.join(tmp, "manifest.json"))) fail("xpi 根目录没有 manifest.json");
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("OK   xpi 解压校验  根级 manifest.json 存在，条目齐全");
}

function psQuote(p) {
  return p.replace(/'/g, "''");
}

// ---------------------------------------------------------------- misc

function report(xpiFile) {
  console.log("");
  console.log("产物：");
  for (const name of fs.readdirSync(dist).sort()) {
    const full = path.join(dist, name);
    if (!fs.statSync(full).isFile()) continue;
    console.log(`  ${rel(full)}  ${size(full)}`);
  }
  if (xpiFile) {
    const sha = execFileSync("certutil", ["-hashfile", xpiFile, "SHA256"], { encoding: "utf8" })
      .split(/\r?\n/)[1]
      ?.trim();
    if (sha) console.log(`\nxpi SHA256: ${sha.replace(/\s+/g, "")}`);
  }
  console.log("\n下一步：node scripts/install.mjs");
  console.log(`stdio 客户端：command=node, args=["${path.join(dist, "stdio.cjs")}"]（见 docs/mcp-clients.md §6）`);
}

function rel(p) {
  return path.relative(root, p).replace(/\\/g, "/");
}

function size(p) {
  const n = fs.statSync(p).size;
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
}

function fail(msg) {
  console.error(`FAIL ${msg}`);
  process.exit(1);
}
