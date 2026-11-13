import crypto from "node:crypto";
import { BridgeError } from "../protocol/errors.ts";

/**
 * 附件分块接收。
 *
 * 为什么分块：`messages.getAttachmentFile` 在扩展侧返回的是整个 File（字节全在 TB 内存里），
 * 一次性把 base64 塞进一帧会超过 native messaging 的帧上限（900KB）——base64 还要膨胀 4/3。
 * 所以协议拆成「元信息 + 按 index 逐块取」：扩展先回 `{size, chunkSize, totalChunks}`，
 * 宿主再按顺序取每一块。
 *
 * 上限 50MB 是产品决策（v1）：再大的附件在扩展侧读完就已经把 TB 内存顶起来了，
 * 分成多少块都救不了，所以直接在元信息阶段用 ATTACHMENT_TOO_LARGE 拒掉。
 */

/** 单块字节数。base64 后约 349KB，留足 900KB 帧上限的余量。 */
export const CHUNK_SIZE = 256 * 1024;

/** v1 单附件上限。 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** 元信息只是查一次 MIME 结构：超时要短，别让一个坏附件卡住整个会话。 */
const META_TIMEOUT_MS = 20_000;
/** 单块读的是已缓存的字节，正常应远快于 20s。 */
const CHUNK_TIMEOUT_MS = 20_000;

export type RpcLike = {
  request: <T = unknown>(op: string, args: unknown, timeoutMs?: number) => Promise<T>;
};

export type ChunkMeta = { size: number; chunkSize: number; totalChunks: number };

export type CollectedAttachment = { bytes: Buffer; sha256: string };

/**
 * 取回整个附件并校验完整性。
 *
 * 三道自洽检查（都是防「扩展回包不合契约」而不是防用户）：
 *  1) 元信息字段必须是合法非负整数，`chunkSize` 必须落在 (0, CHUNK_SIZE] —— 超了单块 base64 会破帧；
 *  2) `totalChunks` 必须等于 `ceil(size/chunkSize)`，否则可能是死循环（扩展 bug）或半截数据；
 *  3) 实收字节数必须严格等于 `size`（以及过程中一旦超出就立刻中止，不无限累积内存）。
 */
export async function collectAttachment(
  rpc: RpcLike,
  // id 的 string/number 类型由数据源（Thunderbird）决定，本模块只透传，不做类型转换
  ids: { messageId: string | number; partName: string },
): Promise<CollectedAttachment> {
  const meta = await rpc.request<ChunkMeta>("messages.getAttachmentFile", ids, META_TIMEOUT_MS);

  const size = asCount(meta, "size");
  const chunkSize = asCount(meta, "chunkSize");
  const totalChunks = asCount(meta, "totalChunks");

  if (size > MAX_ATTACHMENT_BYTES) {
    throw new BridgeError(
      "ATTACHMENT_TOO_LARGE",
      `附件 ${size} 字节超过单附件上限 ${MAX_ATTACHMENT_BYTES} 字节（50MB）`,
    );
  }
  if (chunkSize <= 0 || chunkSize > CHUNK_SIZE) {
    throw new BridgeError(
      "INTERNAL",
      `附件分块大小非法: ${chunkSize}（必须在 1..${CHUNK_SIZE}，否则单帧 base64 会超过帧上限）`,
    );
  }
  const expectedChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
  if (totalChunks !== expectedChunks) {
    throw new BridgeError(
      "INTERNAL",
      `附件分块信息自相矛盾: size=${size} chunkSize=${chunkSize} 应分 ${expectedChunks} 块，扩展却说 ${totalChunks} 块`,
    );
  }

  const parts: Buffer[] = [];
  let received = 0;
  for (let i = 0; i < totalChunks; i++) {
    const chunk = await rpc.request<{ index: number; base64: string }>(
      "attachment.chunk",
      { ...ids, index: i },
      CHUNK_TIMEOUT_MS,
    );
    if (!chunk || typeof chunk.base64 !== "string") {
      throw new BridgeError("INTERNAL", `附件第 ${i} 块缺少 base64 内容`);
    }
    const part = Buffer.from(chunk.base64, "base64");
    received += part.length;
    if (received > size) {
      throw new BridgeError(
        "INTERNAL",
        `附件字节数超出声明的 size: 已收 ${received} 字节 > size=${size}（第 ${i} 块）`,
      );
    }
    parts.push(part);
  }

  const bytes = Buffer.concat(parts);
  if (bytes.length !== size) {
    throw new BridgeError("INTERNAL", `附件长度不一致: 期望 ${size} 字节，实收 ${bytes.length} 字节`);
  }
  return { bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

/** 元信息字段校验：非负整数，否则 INTERNAL（这是扩展违约，不是用户输入问题）。 */
function asCount(meta: unknown, field: keyof ChunkMeta): number {
  const raw = ((meta ?? {}) as Record<string, unknown>)[field];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new BridgeError("INTERNAL", `附件分块信息非法: ${field}=${JSON.stringify(raw)}`);
  }
  return raw;
}
