export const MAX_FRAME_BYTES = 900_000;

export type Frame =
  | { t: "req"; id: string; op: string; args: unknown }
  | { t: "res"; id: string; ok: true; data: unknown }
  | { t: "res"; id: string; ok: false; code: string; message: string }
  | { t: "ping" }
  | { t: "pong" }
  | { t: "hello"; version: number; extensionVersion: string }
  // 扩展 → 宿主单向通知（如 settings.changed）；不参与请求/响应配对
  | { t: "notify"; event: string; data: unknown };

export function encodeFrame(f: Frame): Buffer {
  const payload = Buffer.from(JSON.stringify(f), "utf8");
  if (payload.length > MAX_FRAME_BYTES) throw new Error(`frame too large: ${payload.length}`);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length, 0);
  return Buffer.concat([head, payload]);
}

export class FrameDecoder {
  #buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    const out: Frame[] = [];
    while (this.#buf.length >= 4) {
      const len = this.#buf.readUInt32LE(0);
      if (len > MAX_FRAME_BYTES) throw new Error(`frame too large: ${len}`);
      if (this.#buf.length < 4 + len) break;
      const raw = this.#buf.subarray(4, 4 + len).toString("utf8");
      this.#buf = this.#buf.subarray(4 + len);
      try {
        out.push(JSON.parse(raw) as Frame);
      } catch {
        throw new Error(`bad frame: ${raw.slice(0, 80)}`);
      }
    }
    return out;
  }
}
