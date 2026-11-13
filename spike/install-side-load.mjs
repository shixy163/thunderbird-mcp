// 侧载（sideload）安装 spike 扩展：不需要 about:debugging，也不需要改签名 pref。
// 原理：Thunderbird 启动时会扫描 <profile>/extensions/ 下的未打包扩展目录，
// 以目录名作为扩展 id 注册。TB 的这个构建 MOZ_REQUIRE_SIGNING=false，
// 且 xpinstall.signatures.required 的默认值为 false，因此未签名也能被加载。
import fs from "node:fs";
import path from "node:path";

const PROFILE = "C:\\Users\\shixy\\AppData\\Roaming\\Thunderbird\\Profiles\\wfnffuru.default-release-1";
const EXT_ID = "tbmail-mcp@local";
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const srcDir = path.join(here, "extension");
const dstDir = path.join(PROFILE, "extensions", EXT_ID);

if (!fs.existsSync(srcDir)) {
  console.error("找不到源目录:", srcDir);
  process.exit(1);
}

fs.mkdirSync(dstDir, { recursive: true });
for (const f of fs.readdirSync(srcDir)) {
  const s = path.join(srcDir, f);
  if (fs.statSync(s).isFile()) {
    fs.copyFileSync(s, path.join(dstDir, f));
    console.log("copied", f);
  }
}
console.log(`\n侧载目录已就绪：${dstDir}`);
console.log("提示：Thunderbird 运行中也能就绪，重启后生效。");
