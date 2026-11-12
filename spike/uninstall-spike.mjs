import { execFileSync } from "node:child_process";

const key = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\local.tbmail.mcp";
try {
  execFileSync("reg", ["delete", key, "/f"], { stdio: "inherit" });
  console.log("removed:", key);
} catch {
  console.log("nothing to remove:", key);
}
