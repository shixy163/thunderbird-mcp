import type { Frame } from "./frames.ts";
import { BridgeError, isErrorCode } from "./errors.ts";

export const ALLOWED_OPS: ReadonlySet<string> = new Set([
  "messages.query",
  "messages.continueList",
  "messages.abortList",
  "messages.getFull",
  "messages.listAttachments",
  "messages.getAttachmentFile",
  // 附件分块读取：getAttachmentFile 只回元信息，字节按 index 逐块取（见 src/util/chunk.ts）
  "attachment.chunk",
  "messages.update",
  "messages.move",
  "messages.delete",
  "messages.saveMessage",
  "messages.tags.list",
  "accounts.list",
  "folders.resolve",
  "contacts.quickSearch",
  "contacts.get",
  "messages.sendMessage",
  "settings.get",
]);

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

let seq = 0;

export class RpcClient {
  #pending = new Map<string, Pending>();
  #connected = false;
  #sink: (f: Frame) => void;
  #defaultTimeoutMs: number;

  constructor(sink: (f: Frame) => void, opts: { defaultTimeoutMs?: number } = {}) {
    this.#sink = sink;
    this.#defaultTimeoutMs = opts.defaultTimeoutMs ?? 10_000;
  }

  get connected(): boolean {
    return this.#connected;
  }

  /** 只读：当前挂起中的请求数（用于测试与诊断，不参与业务逻辑）。 */
  get pendingCount(): number {
    return this.#pending.size;
  }

  setConnected(v: boolean): void {
    this.#connected = v;
    if (!v) this.closeAll(new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未连接"));
  }

  request<T = unknown>(op: string, args: unknown, timeoutMs = this.#defaultTimeoutMs): Promise<T> {
    if (!ALLOWED_OPS.has(op)) {
      return Promise.reject(new BridgeError("BAD_REQUEST", `op 不在白名单: ${op}`));
    }
    if (!this.#connected) {
      return Promise.reject(new BridgeError("THUNDERBIRD_NOT_CONNECTED", "Thunderbird 未运行或扩展未加载"));
    }
    const id = `u-${++seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // timer 已 fired，无需再 clearTimeout；只需移除挂起项
        this.#pending.delete(id);
        reject(new BridgeError("THUNDERBIRD_TIMEOUT", `op 超时(${timeoutMs}ms): ${op}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.#sink({ t: "req", id, op, args });
    });
  }

  feed(f: Frame): void {
    if (f.t !== "res") return;
    const p = this.#pending.get(f.id);
    if (!p) return;
    this.#pending.delete(f.id);
    clearTimeout(p.timer);
    if (f.ok) p.resolve(f.data);
    else p.reject(new BridgeError(isErrorCode(f.code) ? f.code : "INTERNAL", f.message));
  }

  closeAll(err = new BridgeError("INTERNAL", "RPC 通道关闭")): void {
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.#pending.clear();
  }
}
