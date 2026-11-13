import { spawn } from "node:child_process";
import fs from "node:fs";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// 真机对照：同一份 host，直连 HTTP 的 tools/list vs 经 stdio 代理的 tools/list 必须逐字相等；
// 另外用只读的 list_folders 真跑一次 tools/call（无副作用）。
const URL_ = "http://127.0.0.1:8765/mcp";
const AUTH = fs.readFileSync("C:/Users/shixy/.tbmail-mcp/token", "utf8").trim();

const direct = new Client({ name: "direct", version: "0" }, { capabilities: {} });
await direct.connect(
  new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { Authorization: AUTH } } }),
);
const directTools = (await direct.listTools()).tools;
const directCall = await direct.callTool({ name: "list_folders", arguments: {} });
await direct.close();

const child = spawn(process.execPath, ["dist/stdio.cjs"], {
  cwd: "D:/Code/thunderbird_skill",
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});
let out = "";
let err = "";
child.stdout.on("data", (c) => (out += c));
child.stderr.on("data", (c) => (err += c));
const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cmp", version: "0" } } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_folders", arguments: {} } });

const deadline = Date.now() + 20000;
while (Date.now() < deadline && !(out.includes('"id":2') && out.includes('"id":3'))) {
  await new Promise((r) => setTimeout(r, 50));
}
child.stdin.end();
const code = await new Promise((r) => child.once("exit", r));

const msgs = out.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const stdioTools = msgs.find((m) => m.id === 2).result.tools;
const stdioCall = msgs.find((m) => m.id === 3).result;

console.log("exit:", code);
console.log("tools 数量 direct/stdio:", directTools.length, "/", stdioTools.length);
console.log("tools/list 逐字相等（含 inputSchema/outputSchema/annotations）:", JSON.stringify(directTools) === JSON.stringify(stdioTools));
assert.deepEqual(stdioTools, directTools);

const directText = directCall.content?.[0]?.text;
const stdioText = stdioCall.content?.[0]?.text;
console.log("list_folders 直连/代理结果相等:", directText === stdioText);
console.log("list_folders 结果前 200 字:", String(stdioText).slice(0, 200));
console.log("isError:", JSON.stringify(stdioCall.isError));
console.log("stderr:", err.trim());
