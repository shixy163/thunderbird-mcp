import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dst = path.join(os.homedir(), "AppData", "Roaming", "tbmail-mcp");
fs.mkdirSync(dst, { recursive: true });
fs.copyFileSync(path.join(here, "host", "ping-host.js"), path.join(dst, "ping-host.js"));
fs.copyFileSync(path.join(here, "host", "run-host.cmd"), path.join(dst, "run-host.cmd"));

const hostPath = path.join(dst, "run-host.cmd");
const manifest = fs
  .readFileSync(path.join(here, "host", "local.tbmail.mcp.json"), "utf8")
  .replace("__HOST_PATH__", hostPath.replace(/\\/g, "\\\\"));
fs.writeFileSync(path.join(dst, "local.tbmail.mcp.json"), manifest);

const key = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp";
execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", path.join(dst, "local.tbmail.mcp.json"), "/f"], { stdio: "inherit" });
console.log("installed:", key);
