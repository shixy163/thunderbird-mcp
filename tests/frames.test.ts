import test from "node:test";
import assert from "node:assert/strict";
import { encodeFrame, FrameDecoder } from "../src/protocol/frames.ts";

test("encodeFrame 前缀为 4 字节小端长度", () => {
  const b = encodeFrame({ t: "ping" });
  assert.equal(b.readUInt32LE(0), b.length - 4);
  assert.deepEqual(JSON.parse(b.subarray(4).toString("utf8")), { t: "ping" });
});

test("decoder 能跨 chunk 拼接", () => {
  const d = new FrameDecoder();
  const whole = encodeFrame({ t: "ping" });
  assert.deepEqual(d.push(whole.subarray(0, 2)), []);
  assert.deepEqual(d.push(whole.subarray(2)), [{ t: "ping" }]);
});

test("decoder 一次解析多帧", () => {
  const d = new FrameDecoder();
  const buf = Buffer.concat([encodeFrame({ t: "ping" }), encodeFrame({ t: "pong" })]);
  assert.deepEqual(d.push(buf), [{ t: "ping" }, { t: "pong" }]);
});

test("decoder 对超长帧抛错", () => {
  const d = new FrameDecoder();
  const head = Buffer.alloc(4);
  head.writeUInt32LE(1_000_000, 0);
  assert.throws(() => d.push(head), /frame too large/);
});

test("decoder 对非法 JSON 抛错并带 code", () => {
  const d = new FrameDecoder();
  const payload = Buffer.from("not json", "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  assert.throws(() => d.push(Buffer.concat([head, payload])), /bad frame/);
});
