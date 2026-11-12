// 无 Thunderbird 的帧协议自测：拉起 ping-host.js，灌一帧 {"t":"hello"}，断言回 {"t":"ping","echo":"hello-ok"}。
// 用法: node spike/host/frame-selftest.mjs [<宿主命令>]
//   不给参数 → 直接用 node 跑 ping-host.js（只验证编解码）
//   给参数   → 用该命令当宿主（如已安装的 run-host.cmd，验证 .cmd 垫片能否被拉起）
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(here, "ping-host.js");
const viaCmd = process.argv[2];

const child = viaCmd
  ? spawn(viaCmd, { shell: true, stdio: ["pipe", "pipe", "inherit"] })
  : spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "inherit"] });

let buf = Buffer.alloc(0);
const timer = setTimeout(() => {
  console.error("FAIL: timeout, no framed reply in 4s");
  child.kill();
  process.exit(1);
}, 4000);

child.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const len = buf.readUInt32LE(0);
  if (buf.length < 4 + len) return;
  const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
  clearTimeout(timer);
  console.log("host reply:", JSON.stringify(msg));
  const ok = msg.t === "ping" && msg.echo === "hello-ok";
  console.log(ok ? `PASS: frame codec ok (t=ping, echo=hello-ok) via=${viaCmd ?? "node " + HOST}` : "FAIL: unexpected reply");
  child.stdin.end();
  process.exitCode = ok ? 0 : 1;
});

child.on("exit", (code) => {
  clearTimeout(timer);
  console.log("host exit code:", code);
  if (process.exitCode === undefined) process.exitCode = 1;
});

const payload = Buffer.from(JSON.stringify({ t: "hello", version: "0.0.1" }), "utf8");
const head = Buffer.alloc(4);
head.writeUInt32LE(payload.length, 0);
child.stdin.write(Buffer.concat([head, payload]));
