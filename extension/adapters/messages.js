/* global messenger, TBM */
// 脚本加载顺序的第 4 个（在 rpc.js 之后、background.js 之前）。
//
// 本文件分三部分：
//   读能力（Task 6）：messages.query / continueList / abortList / getFull / tags.list —— 真实实现
//   附件（Task 7）：messages.getAttachmentFile + attachment.chunk —— 真实实现（带 LRU 字节缓存）
//   写能力（Task 8）：update/move/delete/saveMessage、listAttachments —— 仍是占位，只回 INTERNAL
//
// 占位不能删：宿主 ALLOWED_OPS 已包含这些 op，删掉注册会让 tests/ops-coverage 变红，
// 且真机调用会退化成 "未知 op" 的 BAD_REQUEST（比 INTERNAL 更难诊断）。
//
// 纪律：只做 messenger.* → DTO 的映射，不做业务判断（不排序、不摘要、不转纯文本——
// HTML→纯文本在宿主 src/util/text.ts，好单测也好复用）。
var TBM = globalThis.TBM || (globalThis.TBM = {});

function notImplemented(op) {
  return TBM.error("INTERNAL", `${op} 尚未实现（由后续任务补齐）`);
}

/** TB 抛 "Message not found: <id>."（ext-messages.js 的 get/getFull），翻译成契约里的码。 */
function isNotFound(e) {
  return /Message not found/i.test(String(e && e.message));
}

// ---------------- 附件（Task 7） ----------------
//
// 协议分两段：getAttachmentFile 只回 {size, chunkSize, totalChunks}，字节留在本进程缓存里，
// 之后 attachment.chunk 按 index 逐块取 base64。
//
// 为什么不在 getAttachmentFile 里直接回 base64：native messaging 单帧上限 900KB，
// 而 base64 还要膨胀 4/3 —— 一个 2MB 的附件就会把帧撑爆。256KB 一块 → 约 349KB base64，安全。
TBM.ATTACHMENT_CHUNK_SIZE = 256 * 1024; // 与宿主 src/util/chunk.ts 的 CHUNK_SIZE 同源
TBM.MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
TBM.ATTACHMENT_CACHE_MAX_ENTRIES = 3;
TBM.ATTACHMENT_CACHE_MAX_BYTES = 120 * 1024 * 1024;
/**
 * 「刚被访问过」的保护窗口：淘汰时优先跳过最近这段时间内被 chunk 读过的条目。
 * 理由：两个大附件并发取时，第三个 getAttachmentFile 会把正在分块的那条挤掉，
 * 下一次 attachment.chunk 就只能报 BAD_REQUEST「缓存缺失」。
 */
TBM.ATTACHMENT_CACHE_ACTIVE_MS = 10 * 1000;

/**
 * 附件字节缓存：key = `${messageId}|${partName}`。
 *
 * 必须有上限且要 LRU：本扩展是 persistent 单例，Map 里的 Uint8Array 跨会话累积，
 * 3 个 50MB 附件就把 TB 吃掉了。条目数（3）与总字节（120MB）双闸，先到先淘汰。
 * 上限读 TBM.* 属性而非闭包常量，便于单测把阈值调小来验证淘汰逻辑。
 */
TBM.attachmentCache = new Map();
var attachmentCacheBytes = 0;

TBM.attachmentCacheStats = function attachmentCacheStats() {
  return { entries: TBM.attachmentCache.size, bytes: attachmentCacheBytes };
};

function attachmentKey(messageId, partName) {
  return messageId + "|" + partName;
}

function cacheDrop(key) {
  const hit = TBM.attachmentCache.get(key);
  if (!hit) return;
  attachmentCacheBytes -= hit.bytes.length;
  TBM.attachmentCache.delete(key);
}

/** 取缓存并刷新 LRU 顺序（Map 的迭代顺序就是淘汰顺序），同时续期保护窗口。 */
function cacheTouch(key) {
  const hit = TBM.attachmentCache.get(key);
  if (!hit) return null;
  hit.lastUsedAt = Date.now();
  TBM.attachmentCache.delete(key);
  TBM.attachmentCache.set(key, hit);
  return hit;
}

/**
 * 淘汰一条：优先丢「最近 ATTACHMENT_CACHE_ACTIVE_MS 内没被访问过」的最旧条目，
 * 只有全部候选都还在窗口内时才丢队首（Map 顺序里最久未用的）。
 *
 * 不做精确引用计数：每次 chunk 自动续期就够了。要的是「正在读的那条别被挤掉」，
 * 不是账目精确——引用计数要维护 begin/end，中途报错就会漏减，反而更危险。
 */
function cacheEvictOne() {
  const now = Date.now();
  let oldest = null;
  for (const key of TBM.attachmentCache.keys()) {
    if (oldest === null) oldest = key;
    const hit = TBM.attachmentCache.get(key);
    const usedAt = hit && typeof hit.lastUsedAt === "number" ? hit.lastUsedAt : 0;
    if (now - usedAt >= TBM.ATTACHMENT_CACHE_ACTIVE_MS) {
      cacheDrop(key);
      return;
    }
  }
  if (oldest !== null) cacheDrop(oldest);
}

function cachePut(key, entry) {
  cacheDrop(key);
  entry.lastUsedAt = Date.now();
  while (TBM.attachmentCache.size > 0) {
    const full = TBM.attachmentCache.size >= TBM.ATTACHMENT_CACHE_MAX_ENTRIES;
    const overBytes = attachmentCacheBytes + entry.bytes.length > TBM.ATTACHMENT_CACHE_MAX_BYTES;
    if (!full && !overBytes) break;
    cacheEvictOne();
  }
  TBM.attachmentCache.set(key, entry);
  attachmentCacheBytes += entry.bytes.length;
}

/**
 * getAttachmentFile 的失败翻译。
 * TB 的原始来源（parent/ext-messages.js）：
 *   `Message not found: <id>.` / `Part <partName> not found in message <id>.` /
 *   `Error decrypting message <id>` / `Error reading message <id>`（兜底，交给 normalizeError 归 INTERNAL）
 * 分片不存在用 BAD_REQUEST 而不是 MESSAGE_NOT_FOUND：邮件确实在，错的是 partName，
 * 回 MESSAGE_NOT_FOUND 会把模型引向「重搜邮件」这条死路。
 */
function toAttachmentError(e, messageId, partName) {
  const msg = String((e && e.message) || e);
  if (/Message not found/i.test(msg)) return TBM.error("MESSAGE_NOT_FOUND", `邮件不存在: ${messageId}`);
  if (/Part .*not found/i.test(msg)) {
    return TBM.error("BAD_REQUEST", `附件分片不存在: ${partName}（请先用 get_message 取 attachments[].part_name）`);
  }
  if (/Error decrypting message/i.test(msg)) {
    return TBM.error("INTERNAL", `加密邮件解密失败，取不到附件: ${messageId}`);
  }
  return e;
}

// base64 手写实现：不依赖 btoa（TB 有，但沙箱/MV3 worker 不一定有），也便于逐字节对拍。
TBM.BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

TBM.bytesToBase64 = function bytesToBase64(bytes) {
  const alphabet = TBM.BASE64_ALPHABET;
  const size = bytes.length;
  const full = size - (size % 3);
  let out = "";
  for (let i = 0; i < full; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + alphabet[n & 63];
  }
  const rest = size - full;
  if (rest === 1) {
    const n = bytes[full] << 16;
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + "==";
  } else if (rest === 2) {
    const n = (bytes[full] << 16) | (bytes[full + 1] << 8);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + "=";
  }
  return out;
};

TBM.messages = {
  /**
   * messages.query → {listId, messages}
   *
   * ⚠️ 绝不在这里设置 queryInfo.returnMessageListId：TB 的 MessageQuery.startSearch()
   * 在该选项为真时**直接返回 messageListId 字符串**（ExtensionMessages.sys.mjs），
   * 首屏消息就丢了。分页靠 MessageList.id：null 表示 TB 侧列表已取尽。
   */
  async query({ queryInfo, limit } = {}) {
    const info = Object.assign({}, queryInfo);
    if (typeof limit === "number" && limit > 0) info.messagesPerPage = limit;
    const page = await messenger.messages.query(info);
    return TBM.messages.toPageDto(page);
  },

  /** messages.continueList → {listId, messages}；listId 为空/列表已取尽都返回空页，不报错。 */
  async continueList({ listId } = {}) {
    if (typeof listId !== "string" || listId === "") return { listId: null, messages: [] };
    let page;
    try {
      page = await messenger.messages.continueList(listId);
    } catch (e) {
      // 取尽后 TB 会抛 "No message list for id ..."（列表已从 contextLists 删除）。
      // 这是结束信号，不是故障：当成空页返回，免得模型看到 INTERNAL 去重试。
      if (/No message list for id/i.test(String(e && e.message))) {
        return { listId: null, messages: [] };
      }
      throw e;
    }
    return TBM.messages.toPageDto(page);
  },

  /** MessageList → DTO。TB 侧 id 为 null 表示没有下一页了。 */
  toPageDto(page) {
    const messages = Array.isArray(page)
      ? page
      : Array.isArray(page && page.messages)
        ? page.messages
        : [];
    const listId = page && typeof page.id === "string" && page.id !== "" ? page.id : null;
    return { listId, messages };
  },

  /**
   * messages.abortList → 掐掉 TB 侧的搜索结果列表（={aborted:boolean}）。
   *
   * 为什么必须有：TB 的 startSearch 会在后台继续扫完整个匹配集往 pages 里塞，
   * 宿主只读一页就走时那个 list 会留在扩展上下文继续吃内存，而本扩展是 persistent 单例 → 泄漏跨会话累积。
   *
   * 幂等是硬要求：listId 为空/已失效/TB 已经自己删了（ext-messages.js 的 abortList 走
   * messageListTracker.getList，未知 id 会抛）都当“已经不存在”，**不报错**——
   * 清理失败不该让一次成功的搜索变成失败。
   */
  async abortList({ listId } = {}) {
    if (typeof listId !== "string" || listId === "") return { aborted: false };
    if (!messenger.messages || typeof messenger.messages.abortList !== "function") {
      return { aborted: false };
    }
    try {
      await messenger.messages.abortList(listId);
      return { aborted: true };
    } catch (e) {
      // 只回结构化的“没清成”，不回原文：错误消息里除了 listId 没有更多信息，
      // 而它可能被写进宿主日志，不值得为它扩宽契约。
      return { aborted: false };
    }
  },

  /**
   * messages.getFull → 头部字段 + 选中的正文 + 附件元信息。
   * 头部信息来自 messages.get()（getFull 只返回 MIME 树，没有 subject/author/date）。
   */
  async getFull({ messageId, options } = {}) {
    if (typeof messageId !== "string" || messageId.trim() === "") {
      throw TBM.error("BAD_REQUEST", "缺少 messageId");
    }
    const header = await TBM.messages.getHeader(messageId);
    let full;
    try {
      full = await messenger.messages.getFull(messageId, options);
    } catch (e) {
      if (isNotFound(e)) throw TBM.error("MESSAGE_NOT_FOUND", `邮件不存在: ${messageId}`);
      // "Error reading message" 等（网络/加密/损坏）保持原样，由 normalizeError 归到 INTERNAL
      throw e;
    }
    return TBM.messages.toFullDto(header, full);
  },

  async getHeader(messageId) {
    let header;
    try {
      header = await messenger.messages.get(messageId);
    } catch (e) {
      if (isNotFound(e)) throw TBM.error("MESSAGE_NOT_FOUND", `邮件不存在: ${messageId}`);
      throw e;
    }
    if (!header) throw TBM.error("MESSAGE_NOT_FOUND", `邮件不存在: ${messageId}`);
    return header;
  },

  toFullDto(header, full) {
    const parts = TBM.messages.flattenParts(full);
    const chosen = TBM.messages.pickBodyPart(parts);
    const attachments = parts
      .filter((p) => typeof p.name === "string" && typeof p.partName === "string")
      .map((p) => ({
        name: p.name,
        size: p.size,
        contentType: p.contentType,
        partName: p.partName,
      }));
    return {
      id: header.id,
      subject: header.subject,
      author: header.author,
      recipients: header.recipients || [],
      ccList: header.ccList || [],
      bccList: header.bccList || [],
      date: header.date,
      flagged: header.flagged,
      read: header.read,
      tags: header.tags || [],
      size: header.size,
      headersOnly: !!header.headersOnly,
      folder: header.folder ? { path: header.folder.path, accountId: header.folder.accountId } : null,
      decryptionStatus: full && full.decryptionStatus,
      contentType: chosen.contentType,
      body: chosen.body,
      attachments,
    };
  },

  /** 深度优先摊平 MIME 树（含根）；非对象节点一律忽略，坏数据不该让整封邮件读失败。 */
  flattenParts(part) {
    const out = [];
    const walk = (p, depth) => {
      if (!p || typeof p !== "object" || depth > 50) return;
      out.push(p);
      if (Array.isArray(p.parts)) {
        for (const child of p.parts) walk(child, depth + 1);
      }
    };
    walk(part, 0);
    return out;
  },

  /**
   * 选正文：text/plain > text/html > 任意带 body 的部件。
   * 只考虑 `body` 是字符串且**没有 name** 的部件（有 name 的是附件，TB 不会给它们 body）。
   * 返回值保证有 body 字段（可能是空串），让下游不用处理 undefined。
   */
  pickBodyPart(parts) {
    const candidates = (parts || []).filter((p) => typeof p.body === "string" && typeof p.name !== "string");
    const pick = (re) => candidates.find((p) => re.test(String(p.contentType || "")));
    return pick(/^text\/plain\b/i) || pick(/^text\/html\b/i) || candidates[0] || { contentType: "text/plain", body: "" };
  },

  /**
   * messages.tags.list → [{key, tag, color, ordinal}]
   *
   * manifest 只申请了 messagesTags（改标签），没申请 messagesTagsList（读标签列表）——
   * 这不在 Task 6 的范围（不改 manifest）。所以先试 tags.list，被拒就退到 MV2 的
   * messages.listTags()（schema 里无需额外权限，TB 160 仍在）。两条都不可用才报 PERMISSION_DENIED。
   */
  async tagsList() {
    if (messenger.messages.tags && typeof messenger.messages.tags.list === "function") {
      try {
        const list = await messenger.messages.tags.list();
        if (Array.isArray(list)) return list.map(TBM.messages.toTagDto);
      } catch (e) {
        // 权限不足或接口不可用：走退路，不要在这里把搜索连坐搞挂
      }
    }
    if (typeof messenger.messages.listTags === "function") {
      const list = await messenger.messages.listTags();
      return (Array.isArray(list) ? list : []).map(TBM.messages.toTagDto);
    }
    throw TBM.error(
      "PERMISSION_DENIED",
      "读取标签列表需要 messagesTagsList 权限（或 MV2 的 messages.listTags）",
    );
  },

  toTagDto(t) {
    return {
      key: t && t.key,
      tag: t && t.tag,
      color: t && t.color,
      ordinal: t && t.ordinal,
    };
  },

  // ---------------- 附件分块读取 ----------------

  /**
   * messages.getAttachmentFile → {size, chunkSize, totalChunks}
   *
   * 字节在这里一次性读出并缓存（TB 的 API 只能给整个 File，没有流式接口），
   * 后续 attachment.chunk 从缓存切片。上限于此强制：超 50MB 直接拒且不入缓存，
   * 别再让缓存背上一个 200MB 的附件。
   */
  async getAttachmentFile({ messageId, partName } = {}) {
    if (typeof messageId !== "string" || messageId.trim() === "") {
      throw TBM.error("BAD_REQUEST", "缺少 messageId");
    }
    if (typeof partName !== "string" || partName.trim() === "") {
      throw TBM.error("BAD_REQUEST", "缺少 partName");
    }

    let file;
    try {
      file = await messenger.messages.getAttachmentFile(messageId, partName);
    } catch (e) {
      throw toAttachmentError(e, messageId, partName);
    }
    if (!file || typeof file.arrayBuffer !== "function") {
      throw TBM.error("INTERNAL", `附件内容不可读: ${partName}`);
    }

    // 预检必须在 arrayBuffer() **之前**：File 只是句柄，arrayBuffer() 会把整个附件
    // 物化进 TB 内存（File 自身 + arrayBuffer 副本 ≈ 2 倍）。一个 500MB 附件若靠
    // 读后判长度，在被拒之前就把 TB 顶死了，「护内存」形同虚设。
    // file.size 不可用（非标准 File / 老 TB）时退回下面的读后判定，代价是那一份内存。
    const declaredSize = typeof file.size === "number" ? file.size : null;
    if (declaredSize !== null && declaredSize > TBM.MAX_ATTACHMENT_BYTES) {
      throw TBM.error(
        "ATTACHMENT_TOO_LARGE",
        `附件 ${declaredSize} 字节超过上限 ${TBM.MAX_ATTACHMENT_BYTES} 字节（50MB）`,
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > TBM.MAX_ATTACHMENT_BYTES) {
      throw TBM.error(
        "ATTACHMENT_TOO_LARGE",
        `附件 ${bytes.length} 字节超过上限 ${TBM.MAX_ATTACHMENT_BYTES} 字节（50MB）`,
      );
    }

    const chunkSize = TBM.ATTACHMENT_CHUNK_SIZE;
    cachePut(attachmentKey(messageId, partName), { bytes, chunkSize, size: bytes.length });
    return {
      size: bytes.length,
      chunkSize,
      totalChunks: bytes.length === 0 ? 0 : Math.ceil(bytes.length / chunkSize),
    };
  },

  /**
   * attachment.chunk → {index, base64}
   * index 越界/缓存缺失都是 BAD_REQUEST：宿主拿到半截 base64 会拼出坏文件，
   * 而 sha256 是宿主自己算的，坏文件不会被校验挡住——必须在源头报错。
   */
  async attachmentChunk({ messageId, partName, index } = {}) {
    if (typeof messageId !== "string" || messageId === "") {
      throw TBM.error("BAD_REQUEST", "缺少 messageId");
    }
    if (typeof partName !== "string" || partName === "") {
      throw TBM.error("BAD_REQUEST", "缺少 partName");
    }
    if (!Number.isInteger(index) || index < 0) {
      throw TBM.error("BAD_REQUEST", `index 非法: ${String(index)}`);
    }

    const hit = cacheTouch(attachmentKey(messageId, partName));
    if (!hit) {
      throw TBM.error(
        "BAD_REQUEST",
        `附件缓存缺失（messageId=${messageId}, partName=${partName}），请重新调用 get_attachment`,
      );
    }
    const start = index * hit.chunkSize;
    if (start >= hit.size) {
      throw TBM.error("BAD_REQUEST", `index 越界: ${index}（共 ${hit.size} 字节 / 每块 ${hit.chunkSize}）`);
    }
    const end = Math.min(start + hit.chunkSize, hit.size);
    return { index, base64: TBM.bytesToBase64(hit.bytes.subarray(start, end)) };
  },
};

Object.assign(TBM.handlers, {
  "messages.query": (args) => TBM.messages.query(args),
  "messages.continueList": (args) => TBM.messages.continueList(args),
  "messages.abortList": (args) => TBM.messages.abortList(args),
  "messages.getFull": (args) => TBM.messages.getFull(args),
  "messages.listAttachments": () => {
    throw notImplemented("messages.listAttachments");
  },
  "messages.getAttachmentFile": (args) => TBM.messages.getAttachmentFile(args),
  "attachment.chunk": (args) => TBM.messages.attachmentChunk(args),
  "messages.update": () => {
    throw notImplemented("messages.update");
  },
  "messages.move": () => {
    throw notImplemented("messages.move");
  },
  "messages.delete": () => {
    throw notImplemented("messages.delete");
  },
  "messages.saveMessage": () => {
    throw notImplemented("messages.saveMessage");
  },
  "messages.tags.list": (args) => TBM.messages.tagsList(args),
});
