import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const ROOT = "D:/Code/thunderbird_skill";
const AUTH = `Bearer ${"t".repeat(43)}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbg-"));
const token = path.join(dir, "token");
fs.writeFileSync(token, AUTH);

const sessions = new Map();
const httpServer = http.createServer(async (req, res) => {
  const sid = req.headers["mcp-session-id"];
  let transport = typeof sid === "string" ? sessions.get(sid) : undefined;
  if (!transport) {
    const created = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => sessions.set(id, created),
    });
    const mcp = new Server({ name: "fake", version: "0" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "ping_tool", inputSchema: { type: "object" } }],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
    await mcp.connect(created);
    transport = created;
  }
  await transport.handleRequest(req, res);
});
await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${httpServer.address().port}/mcp`;

const child = spawn(process.execPath, ["--experimental-strip-types", "src/stdio/main.ts"], {
  cwd: ROOT,
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, TBMAIL_BRIDGE_URL: url, TBMAIL_TOKEN_FILE: token },
});
let out = "";
let err = "";
child.stdout.on("data", (c) => (out += c));
child.stderr.on("data", (c) => (err += c));
child.stdin.write(
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } }) + "\n",
);
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");

await new Promise((r) => { const iv = setInterval(() => { if (out.includes('"id":2')) { clearInterval(iv); r(); } }, 5); });
child.stdin.end();
child.once("exit", (code) => {
  console.log("exit:", code);
  console.log("--- stdout ---\n" + out);
  console.log("--- stderr ---\n" + err);
  void httpServer.close();
  process.exit(0);
});
setTimeout(() => {
  console.log("TIMEOUT");
  child.kill();
}, 8000);
