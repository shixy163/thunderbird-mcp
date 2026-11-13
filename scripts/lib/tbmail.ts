/**
 * 安装器/体检脚本共用的纯逻辑：路径约定、Thunderbird profile 解析、扩展状态解析、prefs 编辑、reg 输出解析。
 *
 * 约定：
 * - 状态（token/日志）在 `~/.tbmail-mcp`，直接复用 `src/bridge/token.ts` 的常量，**不复制字面量**。
 * - native messaging 清单在 `%APPDATA%\tbmail-mcp`（Thunderbird 认的路径，与状态目录是两个地方）。
 * - 这里的解析函数全部是纯函数，便于单测；碰磁盘/进程的部分才用 fs / child_process。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_TOKEN_FILE, STATE_DIR } from "../../src/bridge/token.ts";

export const HOST_NAME = "local.tbmail.mcp";
export const EXTENSION_ID = "tbmail-mcp@local";
export const DEFAULT_PORT = 8765;

export { STATE_DIR, DEFAULT_TOKEN_FILE };
export const TOKEN_FILE = DEFAULT_TOKEN_FILE;
export const LOG_FILE = path.join(STATE_DIR, "bridge.log");

/** `%APPDATA%`：清单与启动器必须放在这里，Thunderbird 只按这个位置找 native host。 */
const APPDATA = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
export const INSTALL_DIR = path.join(APPDATA, "tbmail-mcp");
export const MANIFEST_FILE = path.join(INSTALL_DIR, `${HOST_NAME}.json`);
export const LAUNCHER_FILE = path.join(INSTALL_DIR, "tbmail-mcp.cmd");
export const REGISTRY_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
export const THUNDERBIRD_HOME = path.join(APPDATA, "Thunderbird");

// ---------------------------------------------------------------- profile

export type ProfileRef = { path: string; name: string; isDefault: boolean };
export type ProfilePick = { path: string; source: string };

type IniSection = { name: string; values: Record<string, string> };

/** 极简 INI 解析：Thunderbird 的 profiles.ini / installs.ini 只用 `[段]` + `key=value`。 */
export function parseIniSections(text: string): IniSection[] {
  const sections: IniSection[] = [];
  let current: IniSection | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith(";") || line.startsWith("#")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      current = { name: header[1]!.trim(), values: {} };
      sections.push(current);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) current.values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return sections;
}

/** profiles.ini 的 `Path` 可能是相对（`Profiles/xxx.default`）或绝对路径。 */
export function resolveProfilePath(p: string, isRelative: boolean, baseDir: string): string {
  return isRelative ? path.resolve(baseDir, p) : path.resolve(p);
}

export function parseProfilesIni(text: string, baseDir: string): ProfileRef[] {
  return parseIniSections(text)
    .filter((s) => /^Profile\d+$/i.test(s.name) && Boolean(s.values.Path))
    .map((s) => ({
      path: resolveProfilePath(s.values.Path!, s.values.IsRelative !== "0", baseDir),
      name: s.values.Name ?? s.name,
      isDefault: s.values.Default === "1",
    }));
}

/** installs.ini 记录「上次用哪个 profile 启动」，可作 profiles.ini 缺失时的兜底。 */
export function parseInstallsIni(text: string, baseDir: string): ProfileRef[] {
  return parseIniSections(text)
    .filter((s) => Boolean(s.values.Default))
    .map((s) => ({
      path: resolveProfilePath(s.values.Default!, true, baseDir),
      name: s.name,
      isDefault: true,
    }));
}

export function readProfiles(home: string = THUNDERBIRD_HOME): ProfileRef[] {
  const ini = readTextIfExists(path.join(home, "profiles.ini"));
  if (ini !== undefined) {
    const list = parseProfilesIni(ini, home);
    if (list.length > 0) return list;
  }
  const installs = readTextIfExists(path.join(home, "installs.ini"));
  if (installs !== undefined) {
    const list = parseInstallsIni(installs, home);
    if (list.length > 0) return list;
  }
  // 最后兜底：直接列 Profiles 目录（老版本/被手工改过 ini 时仍能工作）
  try {
    return fs
      .readdirSync(path.join(home, "Profiles"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ path: path.join(home, "Profiles", d.name), name: d.name, isDefault: false }));
  } catch {
    return [];
  }
}

/**
 * 选定要检查/写入的 profile。优先级：
 * 唯一 profile > 已装本扩展的 profile > profiles.ini 默认 > 名字含 `.default` > 第一个。
 * 多 profile 下写错 prefs.js 会「看起来成功但没效果」，所以顺序必须确定且可解释。
 */
export function pickProfile(home: string = THUNDERBIRD_HOME): ProfilePick | null {
  const profiles = readProfiles(home);
  if (profiles.length === 0) return null;
  if (profiles.length === 1) return { path: profiles[0]!.path, source: "唯一 profile" };

  const withExtension = profiles.find((p) => readExtensionState(p.path).found);
  if (withExtension) return { path: withExtension.path, source: `extensions.json 含 ${EXTENSION_ID}` };

  const byDefault = profiles.find((p) => p.isDefault);
  if (byDefault) return { path: byDefault.path, source: "profiles.ini 的 Default=1" };

  const byName = profiles.find((p) => /\.default/i.test(path.basename(p.path)));
  if (byName) return { path: byName.path, source: "目录名含 .default" };

  return { path: profiles[0]!.path, source: "profiles.ini 第一个 profile" };
}

// ---------------------------------------------------------------- 扩展状态

export type ExtensionState = {
  found: boolean;
  active: boolean;
  userDisabled: boolean;
  appDisabled: boolean;
  version: string | null;
  /** 扩展显示名（`defaultLocale.name` 优先）；同 id 不同名说明装的是另一个构建。 */
  name: string | null;
  /** 解析/读取失败的原因；成功为 null。 */
  error: string | null;
  /** 侧载目录 `<profile>/extensions/<id>/` 是否存在（与 xpi 安装互不影响）。 */
  sideloadDir: boolean;
};

const EMPTY_EXTENSION_STATE: ExtensionState = {
  found: false,
  active: false,
  userDisabled: false,
  appDisabled: false,
  version: null,
  name: null,
  error: null,
  sideloadDir: false,
};

/**
 * 读 `extensions.json`。Thunderbird 只在启动/变更/退出时重写它，所以 TB 运行中的结果可能滞后。
 * 缺字段一律按 false 处理（TB 只在 true 时写这些键）。
 */
export function readExtensionState(profilePath: string, id: string = EXTENSION_ID): ExtensionState {
  const sideloadDir = fs.existsSync(path.join(profilePath, "extensions", id, "manifest.json"));
  const file = path.join(profilePath, "extensions.json");
  const text = readTextIfExists(file);
  if (text === undefined) return { ...EMPTY_EXTENSION_STATE, sideloadDir, error: `extensions.json 不存在: ${file}` };

  let addons: unknown;
  try {
    addons = (JSON.parse(text) as { addons?: unknown }).addons;
  } catch (e) {
    return { ...EMPTY_EXTENSION_STATE, sideloadDir, error: `extensions.json 解析失败: ${String(e)}` };
  }
  if (!Array.isArray(addons)) return { ...EMPTY_EXTENSION_STATE, sideloadDir, error: "extensions.json 缺少 addons 数组" };

  const addon = addons.find((a): a is Record<string, unknown> => {
    return typeof a === "object" && a !== null && (a as Record<string, unknown>).id === id;
  });
  if (!addon) return { ...EMPTY_EXTENSION_STATE, sideloadDir };

  return {
    found: true,
    active: addon.active === true,
    userDisabled: addon.userDisabled === true,
    appDisabled: addon.appDisabled === true,
    version: typeof addon.version === "string" ? addon.version : null,
    name: extensionName(addon),
    error: null,
    sideloadDir,
  };
}

/** 扩展显示名：TB 把它放在 `defaultLocale.name`，少数构建直接放在 `name`。 */
function extensionName(addon: Record<string, unknown>): string | null {
  const locale = addon.defaultLocale;
  if (typeof locale === "object" && locale !== null) {
    const name = (locale as Record<string, unknown>).name;
    if (typeof name === "string") return name;
  }
  return typeof addon.name === "string" ? addon.name : null;
}

// ---------------------------------------------------------------- prefs

export type PrefEdit = { text: string; changed: boolean; previous: string | null };

/** 读 `user_pref("name", value);` 的原始值（保持字符串形态，不做类型判断）。 */
export function readPrefValue(text: string, name: string): string | null {
  const re = new RegExp(`^\\s*user_pref\\(\\s*"${escapeRegExp(name)}"\\s*,\\s*([^)]*?)\\s*\\)\\s*;`, "m");
  const m = re.exec(text);
  return m ? m[1]! : null;
}

/**
 * 把 `name` 设为 `value`：已存在则替换整行，不存在则追加。
 * 值已相等时返回 `changed:false` 且**原样返回 text**——保证脚本可反复执行而不改文件。
 */
export function applyPref(text: string, name: string, value: number): PrefEdit {
  const previous = readPrefValue(text, name);
  const line = `user_pref("${name}", ${value});`;
  if (previous === String(value)) return { text, changed: false, previous };

  // 按**原文**的行尾写回：Thunderbird 在 Windows 上写的是 CRLF，
  // 统一成 LF 会把整个 prefs.js 的行尾重写一遍（diff 全红，也偏离 TB 自己的写法）。
  // 混合行尾极少见：只要出现过 CRLF 就整文件用 CRLF，避免改一次又多出一种行尾。
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const existing = new RegExp(`^\\s*user_pref\\(\\s*"${escapeRegExp(name)}"\\s*,`);
  const index = lines.findIndex((l) => existing.test(l));
  // 先去掉所有尾部空行，再改写/追加，最后统一补一个行尾 —— 否则 split 出的尾部空串会多出一个空行
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (index >= 0) lines[index] = line;
  else lines.push(line);
  return { text: `${lines.join(eol)}${eol}`, changed: true, previous };
}

// ---------------------------------------------------------------- 注册表删除判定

export type RegistryRemoval = {
  /** missing = 键本来不在；delete = 可安全删；keep = 值不属于本安装，默认不删。 */
  action: "missing" | "delete" | "keep";
  reason: string;
};

/**
 * 卸载时该不该删注册表项。
 *
 * 只看「键存在」就删是错的：用户可能把同名的 native host 改指到自己的启动器，
 * 那样卸载会把别人的配置连根拔掉。默认只删**值等于本安装清单**的项，
 * 其余情况打 WARN，用户显式给 `--force` 才删。
 */
export function decideRegistryRemoval(
  currentValue: string | null,
  expectedManifest: string,
  force: boolean,
): RegistryRemoval {
  if (currentValue === null) return { action: "missing", reason: "注册表项不存在" };
  if (samePath(currentValue, expectedManifest)) {
    return { action: "delete", reason: "默认值指向本安装的清单" };
  }
  if (force) {
    return { action: "delete", reason: `--force：强制删除（原值 ${currentValue}）` };
  }
  return {
    action: "keep",
    reason: `注册表默认值不指向本安装的清单（当前 ${currentValue}，预期 ${expectedManifest}），默认不删`,
  };
}

/** Windows 路径大小写不敏感，比较前先归一化。 */
function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// ---------------------------------------------------------------- 注册表

/** 从 `reg query <key> /ve` 输出里取 (Default) 的值；取不到返回 null。 */
export function parseRegDefaultValue(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s+\(Default\)\s+REG_\w+\s+(.*)$/.exec(line);
    if (m) return m[1]!.trim();
  }
  // 部分本地化输出把 (Default) 省略成「第一行 REG_SZ」
  for (const line of output.split(/\r?\n/)) {
    const m = /REG_SZ\s+(.+)$/.exec(line);
    if (m) return m[1]!.trim();
  }
  return null;
}

/** 从启动器 `.cmd` 里取出被引号包住的绝对路径（第 1 个 = node，第 2 个 = 入口脚本）。 */
export function parseLauncherPaths(content: string): string[] {
  const out: string[] = [];
  const re = /"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) out.push(m[1]!);
  return out;
}

// ---------------------------------------------------------------- 小工具

export function readTextIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
