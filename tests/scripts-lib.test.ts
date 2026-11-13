import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  applyPref,
  decideRegistryRemoval,
  parseInstallsIni,
  parseLauncherPaths,
  parseProfilesIni,
  parseRegDefaultValue,
  pickProfile,
  readExtensionState,
  readPrefValue,
  resolveProfilePath,
} from "../scripts/lib/tbmail.ts";
import { buildZip, collectFiles, crc32 } from "../scripts/lib/zip.ts";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tbmail-scripts-"));
}

// ---------------------------------------------------------------- profile ini

test("parseProfilesIni 解析相对/绝对路径与 Default 标记", () => {
  const ini = `[General]
StartWithLastProfile=1
Version=2

[Profile0]
Name=default
IsRelative=1
Path=Profiles/aaa.default
Default=1

[Profile1]
Name=legacy
IsRelative=0
Path=D:\\\\Mail\\\\legacy
`;
  const list = parseProfilesIni(ini, "C:\\AppData\\Thunderbird");
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    path: path.resolve("C:\\AppData\\Thunderbird", "Profiles/aaa.default"),
    name: "default",
    isDefault: true,
  });
  assert.equal(list[1]!.name, "legacy");
  assert.equal(list[1]!.path, path.resolve("D:\\Mail\\legacy"));
  assert.equal(list[1]!.isDefault, false);
});

test("parseProfilesIni 忽略非 Profile 段与注释", () => {
  const ini = `[Install4F96D1932A9F858E]
Default=Profiles/x.default
Locked=1
`;
  assert.deepEqual(parseProfilesIni(ini, "C:\\TB"), []);
  assert.equal(parseInstallsIni(ini, "C:\\TB").length, 1);
});

test("resolveProfilePath 处理相对与绝对路径", () => {
  assert.equal(resolveProfilePath("Profiles/a", true, "C:\\TB"), path.resolve("C:\\TB", "Profiles/a"));
  assert.equal(resolveProfilePath("D:\\p", false, "C:\\TB"), path.resolve("D:\\p"));
});

// ---------------------------------------------------------------- prefs

test("readPrefValue 读出数字/布尔/字符串值", () => {
  const text = [
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("extensions.autoDisableScopes", 15);',
    'user_pref("mail.bool", true);',
  ].join("\n");
  assert.equal(readPrefValue(text, "extensions.autoDisableScopes"), "15");
  assert.equal(readPrefValue(text, "browser.startup.homepage"), '"about:blank"');
  assert.equal(readPrefValue(text, "mail.bool"), "true");
  assert.equal(readPrefValue(text, "nope"), null);
});

test("applyPref 缺失时追加且不动其它行", () => {
  const before = 'user_pref("a", 1);\n';
  const edit = applyPref(before, "extensions.autoDisableScopes", 0);
  assert.equal(edit.changed, true);
  assert.equal(edit.previous, null);
  assert.equal(edit.text, 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 0);\n');
});

test("applyPref 已存在时整行替换（不产生重复键）", () => {
  const before = 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 15);\nuser_pref("b", 2);\n';
  const edit = applyPref(before, "extensions.autoDisableScopes", 0);
  assert.equal(edit.changed, true);
  assert.equal(edit.previous, "15");
  const lines = edit.text.trimEnd().split("\n");
  assert.equal(lines.filter((l) => l.includes("extensions.autoDisableScopes")).length, 1);
  assert.match(edit.text, /user_pref\("extensions\.autoDisableScopes", 0\);/);
  assert.equal(edit.text, 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 0);\nuser_pref("b", 2);\n');
});

test("applyPref 值相同则完全不动文件（可反复执行）", () => {
  const before = 'user_pref("extensions.autoDisableScopes", 0);\r\n';
  const edit = applyPref(before, "extensions.autoDisableScopes", 0);
  assert.equal(edit.changed, false);
  assert.equal(edit.text, before); // 连 CRLF 都保持原样：no-op 不该重写文件
});

test("applyPref 保留原文件的 CRLF 行尾（不重写整个 prefs.js）", () => {
  const crlf = 'user_pref("a", 1);\r\nuser_pref("extensions.autoDisableScopes", 15);\r\n';
  const edit = applyPref(crlf, "extensions.autoDisableScopes", 0);
  assert.equal(edit.text, 'user_pref("a", 1);\r\nuser_pref("extensions.autoDisableScopes", 0);\r\n');
  // 不得出现「CRLF 文件被写成 LF」：每一行结束都必须是 \r\n
  assert.equal(/[^\r]\n/.test(edit.text), false);
});

test("applyPref 保留原文件的 LF 行尾", () => {
  const lf = 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 15);\n';
  const edit = applyPref(lf, "extensions.autoDisableScopes", 0);
  assert.equal(edit.text, 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 0);\n');
  assert.equal(edit.text.includes("\r"), false);
});

test("applyPref 处理缺失行尾换行（单行无换行按 LF 补）", () => {
  const noEol = 'user_pref("a", 1);';
  const appended = applyPref(noEol, "extensions.autoDisableScopes", 0);
  assert.equal(appended.text, 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 0);\n');
});

test("applyPref 混合行尾时统一成 CRLF（文档化的分支行为）", () => {
  const mixed = 'user_pref("a", 1);\nuser_pref("extensions.autoDisableScopes", 15);\r\n';
  const edit = applyPref(mixed, "extensions.autoDisableScopes", 0);
  assert.equal(
    edit.text,
    'user_pref("a", 1);\r\nuser_pref("extensions.autoDisableScopes", 0);\r\n',
  );
});

test("decideRegistryRemoval 值指向本安装清单 ⇒ 删", () => {
  const manifest = "C:\\Users\\me\\AppData\\Roaming\\tbmail-mcp\\local.tbmail.mcp.json";
  assert.deepEqual(decideRegistryRemoval(manifest, manifest, false), {
    action: "delete",
    reason: "默认值指向本安装的清单",
  });
  // Windows 路径大小写不敏感：大小写不同仍是同一个文件
  assert.equal(decideRegistryRemoval(manifest.toUpperCase(), manifest, false).action, "delete");
});

test("decideRegistryRemoval 值被改指别处 ⇒ 默认不删（保别人的配置）", () => {
  const manifest = "C:\\Users\\me\\AppData\\Roaming\\tbmail-mcp\\local.tbmail.mcp.json";
  const manual = "C:\\Users\\me\\my-own-host\\run.cmd";
  const result = decideRegistryRemoval(manual, manifest, false);
  assert.equal(result.action, "keep");
  assert.match(result.reason, /不指向本安装的清单/);
  assert.match(result.reason, /my-own-host/);
  // 必须在 reason 里说清当前值，否则用户不知道自己的配置被跳过了
  assert.match(result.reason, /预期 /);
});

test("decideRegistryRemoval 值不匹配 + --force ⇒ 删", () => {
  const manifest = "C:\\Users\\me\\AppData\\Roaming\\tbmail-mcp\\local.tbmail.mcp.json";
  const result = decideRegistryRemoval("C:\\other\\host.cmd", manifest, true);
  assert.equal(result.action, "delete");
  assert.match(result.reason, /--force/);
});

test("decideRegistryRemoval 键不存在 ⇒ missing（不是错误）", () => {
  assert.equal(decideRegistryRemoval(null, "C:\\x.json", false).action, "missing");
  // 不存在时 --force 也没有意义，语义仍应是 missing
  assert.equal(decideRegistryRemoval(null, "C:\\x.json", true).action, "missing");
});

// ---------------------------------------------------------------- 注册表/启动器

test("parseRegDefaultValue 从真实 reg 输出取值", () => {
  const out = [
    "",
    "HKEY_CURRENT_USER\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp",
    "    (Default)    REG_SZ    C:\\Users\\me\\AppData\\Roaming\\tbmail-mcp\\local.tbmail.mcp.json",
    "",
  ].join("\r\n");
  assert.equal(
    parseRegDefaultValue(out),
    "C:\\Users\\me\\AppData\\Roaming\\tbmail-mcp\\local.tbmail.mcp.json",
  );
  assert.equal(parseRegDefaultValue(""), null);
  assert.equal(parseRegDefaultValue("HKEY_CURRENT_USER\\...\r\n"), null);
});

test("parseLauncherPaths 取 node 与入口脚本两个路径", () => {
  const cmd = [
    "@echo off",
    '"D:\\Program Files\\nodejs\\node.exe" "D:\\repo\\dist\\bridge.cjs" --port 8765 --token-file "C:\\Users\\me\\.tbmail-mcp\\token"',
    "",
  ].join("\r\n");
  const paths = parseLauncherPaths(cmd);
  assert.deepEqual(paths, [
    "D:\\Program Files\\nodejs\\node.exe",
    "D:\\repo\\dist\\bridge.cjs",
    "C:\\Users\\me\\.tbmail-mcp\\token",
  ]);
});

// ---------------------------------------------------------------- 扩展状态

function writeProfile(extensionsJson: unknown): string {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "extensions.json"), JSON.stringify(extensionsJson), "utf8");
  return dir;
}

test("readExtensionState 识别已启用与未安装", () => {
  const enabled = writeProfile({
    addons: [{ id: "tbmail-mcp@local", version: "0.1.0", active: true, userDisabled: false, appDisabled: false }],
  });
  const state = readExtensionState(enabled);
  assert.equal(state.found, true);
  assert.equal(state.active, true);
  assert.equal(state.userDisabled, false);
  assert.equal(state.version, "0.1.0");
  assert.equal(state.error, null);

  const other = writeProfile({ addons: [{ id: "someone-else@x", version: "1.0" }] });
  const missing = readExtensionState(other);
  assert.equal(missing.found, false);
  assert.equal(missing.sideloadDir, false);
});

test("readExtensionState 报告侧载被禁用状态", () => {
  const dir = writeProfile({
    addons: [{ id: "tbmail-mcp@local", version: "0.1.0", active: false, foreignInstall: true, userDisabled: true }],
  });
  fs.mkdirSync(path.join(dir, "extensions", "tbmail-mcp@local"), { recursive: true });
  fs.writeFileSync(path.join(dir, "extensions", "tbmail-mcp@local", "manifest.json"), "{}", "utf8");

  const state = readExtensionState(dir);
  assert.equal(state.found, true);
  assert.equal(state.userDisabled, true);
  assert.equal(state.active, false);
  assert.equal(state.sideloadDir, true);
  assert.equal(state.appDisabled, false);
});

test("readExtensionState 容忍坏 JSON 与缺失文件", () => {
  const broken = tmpDir();
  fs.writeFileSync(path.join(broken, "extensions.json"), "{not json", "utf8");
  assert.match(readExtensionState(broken).error ?? "", /解析失败/);

  const empty = readExtensionState(tmpDir());
  assert.equal(empty.found, false);
  assert.match(empty.error ?? "", /不存在/);
});

test("pickProfile 优先选已装本扩展的 profile", () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, "Profiles", "a.default"), { recursive: true });
  fs.mkdirSync(path.join(home, "Profiles", "b.work"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "profiles.ini"),
    ["[Profile0]", "Name=default", "IsRelative=1", "Path=Profiles/a.default", "Default=1", "", "[Profile1]", "Name=work", "IsRelative=1", "Path=Profiles/b.work", ""].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(home, "Profiles", "b.work", "extensions.json"),
    JSON.stringify({ addons: [{ id: "tbmail-mcp@local", version: "0.1.0" }] }),
    "utf8",
  );

  const pick = pickProfile(home);
  assert.equal(pick?.path, path.join(home, "Profiles", "b.work"));
  assert.match(pick?.source ?? "", /extensions\.json/);
});

test("pickProfile 无扩展时退回 profiles.ini 默认", () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, "Profiles", "a.default"), { recursive: true });
  fs.mkdirSync(path.join(home, "Profiles", "b.work"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "profiles.ini"),
    ["[Profile0]", "Name=default", "IsRelative=1", "Path=Profiles/a.default", "Default=1", "", "[Profile1]", "Name=work", "IsRelative=1", "Path=Profiles/b.work", ""].join("\n"),
    "utf8",
  );
  const pick = pickProfile(home);
  assert.equal(pick?.path, path.join(home, "Profiles", "a.default"));
});

test("pickProfile 没有任何 profile 时返回 null", () => {
  assert.equal(pickProfile(tmpDir()), null);
});

// ---------------------------------------------------------------- zip

test("crc32 匹配已知向量", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

function readZip(buf: Buffer): Array<{ name: string; data: Buffer }> {
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50, "EOCD 签名");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  let p = cdOffset;
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, "中央目录签名");
    const method = buf.readUInt16LE(p + 10);
    const crcExpected = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, "本地头签名");
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const body = buf.subarray(start, start + compSize);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(data.length, size);
    assert.equal(crc32(data), crcExpected);

    out.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(p, cdOffset + cdSize, "中央目录长度自洽");
  return out;
}

test("buildZip 产出可被标准逻辑读回的 zip", () => {
  const entries = [
    { name: "manifest.json", data: Buffer.from('{"manifest_version":2}', "utf8") },
    { name: "adapters/messages.js", data: Buffer.from("const a = 1;\n".repeat(200), "utf8") },
  ];
  const zip = buildZip(entries);
  assert.equal(zip.subarray(0, 4).toString("hex"), "504b0304");

  const parsed = readZip(zip);
  assert.deepEqual(
    parsed.map((e) => e.name),
    ["manifest.json", "adapters/messages.js"],
  );
  assert.equal(parsed[0]!.data.toString("utf8"), '{"manifest_version":2}');
  assert.equal(parsed[1]!.data.toString("utf8"), "const a = 1;\n".repeat(200));
});

test("buildZip 固定时间戳 ⇒ 产物逐字节可复现", () => {
  const entries = [{ name: "a.txt", data: Buffer.from("x") }];
  assert.deepEqual(buildZip(entries), buildZip(entries));
});

test("collectFiles 递归收集、跳过隐藏文件、使用 POSIX 相对路径", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), "{}", "utf8");
  fs.writeFileSync(path.join(dir, "adapters", "messages.js"), "// x", "utf8");
  fs.writeFileSync(path.join(dir, ".hidden"), "secret", "utf8");
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "config"), "x", "utf8");

  const files = collectFiles(dir);
  assert.deepEqual(
    files.map((f) => f.name),
    ["adapters/messages.js", "manifest.json"],
  );
});
