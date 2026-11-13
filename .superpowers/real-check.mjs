import { spawn } from "node:child_process";
import fs from "node:fs";

// 真机端到端：不加任何 env 覆盖，走默认 ~/.tbmail-mcp/token + http://127.0.0.1:8765/mcp
const child = spawn(process.execPath, ["dist/stdio.cjs"], {
  cwd: "D:/Code/thunderbird_skill",
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});

let out = "";
let err = "";
child.stdout.on("data", (c) => (out += c));
child.stderr.on("data", (c) => (err += c));

const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stdio-real-check", version: "0" },
  },
});
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });

const deadline = Date.now() + 15000;
while (Date.now() < deadline && !out.includes('"id":2')) {
  await new Promise((r) => setTimeout(r, 50));
}
child.stdin.end();
const code = await new Promise((r) => child.once("exit", r));

const lines = out.split(/\r?\n/).filter((l) => l.trim() !== "");
fs.writeFileSync(".superpowers/stdio-real-stdout.jsonl", lines.join("\n") + "\n");
console.log("exit code:", code);
console.log("stdout lines:", lines.length, "（全部可 JSON.parse =", lines.every((l) => { try { JSON.parse(l); return true; } catch { return false; } }), "）");
for (const line of lines) {
  const msg = JSON.parse(line);
  if (msg.id === 1) console.log("initialize.serverInfo:", JSON.stringify(msg.result.serverInfo), "capabilities:", JSON.stringify(msg.result.capabilities));
  if (msg.id === 2) {
    const tools = msg.result.tools;
    console.log("tools/list count:", tools.length);
    console.log("tool names:", tools.map((t) => t.name).join(", "));
    console.log("有 inputSchema 的工具:", tools.filter((t) => t.inputSchema).length, "/", tools.length);
  }
}
console.log("--- stderr ---");
console.log(err.trim());
