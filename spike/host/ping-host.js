const fs = require("node:fs");
const LOG = require("node:path").join(process.env.APPDATA, "tbmail-mcp", "spike-host.log");
fs.mkdirSync(require("node:path").dirname(LOG), { recursive: true });
const log = (...a) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(" ")}\n`);

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
    buf = buf.subarray(4 + len);
    log("recv", JSON.stringify(msg));
    if (msg.t === "hello") {
      const out = Buffer.from(JSON.stringify({ t: "ping", echo: "hello-ok" }), "utf8");
      const head = Buffer.alloc(4);
      head.writeUInt32LE(out.length, 0);
      process.stdout.write(Buffer.concat([head, out]));
    }
  }
});
process.stdin.on("end", () => { log("stdin end"); process.exit(0); });
log("host started pid=" + process.pid + " argv=" + process.argv.join(" "));
setTimeout(() => { log("no handshake in 5s, exit"); process.exit(3); }, 5000).unref();
