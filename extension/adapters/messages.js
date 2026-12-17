/* global messenger, TBM */
// 脚本加载顺序的第 4 个（在 rpc.js 之后、background.js 之前）。
//
// 本文件分三部分：
//   读能力（Task 6）：messages.query / continueList / abortList / getFull / tags.list —— 真实实现
//   附件（Task 7）：messages.getAttachmentFile + attachment.chunk —— 真实实现（带 LRU 字节缓存）
//   写能力（Task 8）：saveMessage / update / move / delete —— 真实实现；listAttachments 仍是占位
//
// 占位不能删：宿主 ALLOWED_OPS 已包含这些 op，删掉注册会让 tests/ops-coverage 变红，
// 且真机调用会退化成 "未知 op" 的 BAD_REQUEST（比 INTERNAL 更难诊断）。
//
// 写能力的三条硬约束（改这段代码前先读 tests/negative.test.ts）：
//   1) 发信只有 messages.sendMessage 一条路径（可选权限 messages.send，须用户在选项页授权）；不再调 compose 发信、不支持附件；
//   2) 删信只走账户的删除设置（删信 API 的第二个参数是 options，其中带永久删除开关，本桥不传）；
//   3) 每个写 op 都自己校验一遍参数，且一次调用最多 100 封——宿主之外也可能有调用方。
//
// 纪律：只做 messenger.* → DTO 的映射，不做业务判断（不排序、不摘要、不转纯文本——
// HTML→纯文本在宿主 src/util/text.ts，好单测也好复用）。
var TBM = globalThis.TBM || (globalThis.TBM = {});

/** 单封邮件地址总数上限（to+cc+bcc），与宿主 src/tools/send.ts 一致。 */
TBM.MAX_SEND_ADDRESSES = 100;

function notImplemented(op) {
  return TBM.error("INTERNAL", `${op} 尚未实现（由后续任务补齐）`);
}

/** TB 抛 "Message not found: <id>."（ext-messages.js 的 get/getFull），翻译成契约里的码。 */
function isNotFound(e) {
  return /Message not found/i.test(String(e && e.message));
}

/**
 * 写操作的错误翻译。
 *
 * TB 的原始来源（parent/ext-messages.js）：
 *   `Message not found: <id>.`（update）
 *   `Messages in "<folder>" cannot be deleted` / `cannot be moved`
 *   `Operation not permitted for external messages`（搜索结果里的虚拟邮件没有 folder）
 *   `Error updating/deleting message: <原因>` / `messages.saveMessage failed: <原因>`（兜底 → INTERNAL）
 * 翻译不出来的不猜：原样抛出，由 TBM.normalizeError 降级成 INTERNAL。
 */
function toWriteError(op, e) {
  const msg = String((e && e.message) || e);
  if (isNotFound(e)) return TBM.error("MESSAGE_NOT_FOUND", `${op}: ${msg}`);
  if (/cannot be deleted|cannot be moved/i.test(msg)) {
    return TBM.error("PERMISSION_DENIED", `${op}: ${msg}`);
  }
  if (/Operation not permitted for external messages/i.test(msg)) {
    return TBM.error("BAD_REQUEST", `${op}: 该邮件没有落地到文件夹（外部/虚拟邮件），不能直接修改: ${msg}`);
  }
  if (/Folder not found|Message list .* not found/i.test(msg)) {
    return TBM.error("FOLDER_NOT_FOUND", `${op}: ${msg}`);
  }
  return e;
}

/** sendMessage 的失败翻译（TB 的 ext-messages.js 会给错误加 `messages.sendMessage failed:` 前缀）。 */
function toSendError(e) {
  const msg = String((e && e.message) || e);
  if (/is required/i.test(msg) && /to|cc|bcc|newsgroups/i.test(msg)) {
    return TBM.error("BAD_REQUEST", `sendMessage: 收件人不能为空: ${msg}`);
  }
  if (/no (identity|account)|identity.*not found|no default identity/i.test(msg)) {
    return TBM.error("BAD_REQUEST", `sendMessage: 没有可用的发信身份（请先在 Thunderbird 配置账户）: ${msg}`);
  }
  return e;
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
/** 写操作单次最多处理多少封：与宿主 src/tools/schemas.ts 的 MAX_IDS 同源（扩展侧也自己挡一次）。 */
TBM.MAX_WRITE_IDS = 100;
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
    const id = TBM.messages.assertMessageId(messageId, "messages.getFull");
    const header = await TBM.messages.getHeader(id);
    let full;
    try {
      full = await messenger.messages.getFull(id, options);
    } catch (e) {
      if (isNotFound(e)) throw TBM.error("MESSAGE_NOT_FOUND", `邮件不存在: ${id}`);
      // "Error reading message" 等（网络/加密/损坏）保持原样，由 normalizeError 归到 INTERNAL
      throw e;
    }
    return TBM.messages.toFullDto(header, full);
  },

  /**
   * 邮件 id 护栏：接受**非空字符串或有限数字**，**原样返回**。
   *
   * 为什么不做 string ↔ number 转换：id 的真实类型由 Thunderbird 决定
   * （TB 159 真机实测 `MessageHeader.id` 是 number，`get_message {id:1}` 必须能直通）。
   * 把 number 转成 string 再喂给 `messenger.messages.*` 是没验证过的路径，
   * 很可能得到 `Message not found: 1.`——那是用一个新故障换掉旧故障。
   */
  assertMessageId(raw, op) {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
    throw TBM.error("BAD_REQUEST", `${op}: 缺少或非法的 messageId`);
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
    const id = TBM.messages.assertMessageId(messageId, "messages.getAttachmentFile");
    if (typeof partName !== "string" || partName.trim() === "") {
      throw TBM.error("BAD_REQUEST", "缺少 partName");
    }

    let file;
    try {
      file = await messenger.messages.getAttachmentFile(id, partName);
    } catch (e) {
      throw toAttachmentError(e, id, partName);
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
    // 缓存 key 用原始 id（number 也会被拼成 "1|..."，与 attachmentChunk 一致）
    cachePut(attachmentKey(id, partName), { bytes, chunkSize, size: bytes.length });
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
    const id = TBM.messages.assertMessageId(messageId, "attachment.chunk");
    if (typeof partName !== "string" || partName === "") {
      throw TBM.error("BAD_REQUEST", "缺少 partName");
    }
    if (!Number.isInteger(index) || index < 0) {
      throw TBM.error("BAD_REQUEST", `index 非法: ${String(index)}`);
    }

    const hit = cacheTouch(attachmentKey(id, partName));
    if (!hit) {
      throw TBM.error(
        "BAD_REQUEST",
        `附件缓存缺失（messageId=${id}, partName=${partName}），请重新调用 get_attachment`,
      );
    }
    const start = index * hit.chunkSize;
    if (start >= hit.size) {
      throw TBM.error("BAD_REQUEST", `index 越界: ${index}（共 ${hit.size} 字节 / 每块 ${hit.chunkSize}）`);
    }
    const end = Math.min(start + hit.chunkSize, hit.size);
    return { index, base64: TBM.bytesToBase64(hit.bytes.subarray(start, end)) };
  },

  // ---------------- 写能力（Task 8） ----------------
  //
  // 这一层只做「参数校验 + messenger.* 映射」。业务语义（哪些标签算已知、哪些 id 可操作）
  // 在宿主 src/tools/write.ts 里；这里挡的是「宿主之外也可能来的调用方」和 TB 的真实契约差异。

  /**
   * messages.saveMessage → {mode, saved, messages: [{id, folderPath}]}
   *
   * TB 的真实返回值是 `{mode, messages: MessageHeader[]}`（ext-messages.js 的
   * MsgOperationWrapper.doMsgOperation），**不是** {id, folder}。messages 可能是空数组：
   * IMAP 账户的草稿先 APPEND 再等消息分类（msgsClassified），分类慢于 sendMsg 的 resolve
   * 时就拿不到 header。此时「存在哪个文件夹」只能如实回 null，不能编一个路径给模型。
   *
   * mode 被钉死在 draft：template 模式下重复打开会把草稿当模板，本桥只承诺「草稿」。
   */
  async saveMessage({ details, options } = {}) {
    const mode = options && options.mode != null ? options.mode : "draft";
    if (mode !== "draft") {
      throw TBM.error("BAD_REQUEST", `只支持 mode=draft（收到 ${String(mode)}）`);
    }
    const safe = TBM.messages.assertDraftDetails(details);

    let saved;
    try {
      saved = await messenger.messages.saveMessage(safe, { mode: "draft" });
    } catch (e) {
      throw toWriteError("messages.saveMessage", e);
    }

    const list = saved && Array.isArray(saved.messages) ? saved.messages : null;
    if (!list) {
      throw TBM.error("INTERNAL", "messages.saveMessage 未返回 messages 数组（契约已变）");
    }
    const messages = list.map(TBM.messages.savedMessageDto);
    return {
      mode: saved && typeof saved.mode === "string" ? saved.mode : "draft",
      saved: messages.length,
      messages,
    };
  },

  /**
   * NewMessageDetails 白名单化 + 校验。
   * 只挑认识的字段透传：多余字段被丢掉会让调用方以为生效了，所以显式拒绝而不是忽略。
   */
  assertDraftDetails(details) {
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      throw TBM.error("BAD_REQUEST", "缺少 details");
    }
    if (typeof details.subject !== "string") {
      throw TBM.error("BAD_REQUEST", "缺少 subject（可以是空串，但必须是字符串）");
    }
    if (details.attachments != null) {
      throw TBM.error("BAD_REQUEST", "v1 不支持在草稿里带附件");
    }

    const out = { subject: details.subject };
    for (const field of ["to", "cc", "bcc"]) {
      const v = details[field];
      if (v == null) {
        out[field] = [];
        continue;
      }
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.trim() === "")) {
        throw TBM.error("BAD_REQUEST", `${field} 必须是非空字符串数组`);
      }
      out[field] = v.slice();
    }

    const html = typeof details.body === "string" ? details.body : "";
    const plain = typeof details.plainTextBody === "string" ? details.plainTextBody : "";
    // TB 的默认是 `isPlainText = !details.body`；这里同口径，不自己发明第三种默认。
    const isPlain = details.isPlainText == null ? html === "" : details.isPlainText === true;
    if (isPlain) {
      out.isPlainText = true;
      out.plainTextBody = plain;
    } else {
      if (html === "") {
        throw TBM.error("BAD_REQUEST", "isPlainText=false 时必须有 body（HTML）");
      }
      out.isPlainText = false;
      out.body = html;
    }
    return out;
  },

  /**
   * messages.update → {}。
   *
   * TB 的 update 是**单封**的（没有批量），且 `newProperties.read !== null` 这种写法意味着
   * 「没给的属性归一化成 null 后被跳过」——所以只透传调用方真正给的属性，绝不补默认值，
   * 否则 mark_read 会顺手把 flagged/junk 也改成 false。
   *
   * tags 只认 key（tag key 不合法时 TB 用 `MailServices.tags.isValidKey` **静默丢弃**），
   * 名字→key 的映射在宿主 set_tags 里做（它已经读过 tags.list）。
   */
  async update({ messageId, newProperties } = {}) {
    const id = TBM.messages.assertMessageId(messageId, "messages.update");
    const props = TBM.messages.assertMessageProperties(newProperties);
    try {
      await messenger.messages.update(id, props);
    } catch (e) {
      throw toWriteError("messages.update", e);
    }
    return {};
  },

  /** MessageProperties 白名单校验（read/flagged/junk/tags）。 */
  assertMessageProperties(newProperties) {
    if (!newProperties || typeof newProperties !== "object" || Array.isArray(newProperties)) {
      throw TBM.error("BAD_REQUEST", "缺少 newProperties");
    }
    const allowed = ["read", "flagged", "junk", "tags"];
    const out = {};
    for (const key of Object.keys(newProperties)) {
      if (!allowed.includes(key)) {
        throw TBM.error("BAD_REQUEST", `不支持的属性: ${key}（只允许 ${allowed.join("/")}）`);
      }
      const v = newProperties[key];
      if (v == null) continue;
      if (key === "tags") {
        if (!Array.isArray(v) || v.some((t) => typeof t !== "string" || t === "")) {
          throw TBM.error("BAD_REQUEST", "tags 必须是非空字符串数组");
        }
        out.tags = v.slice();
      } else {
        if (typeof v !== "boolean") {
          throw TBM.error("BAD_REQUEST", `${key} 必须是布尔值`);
        }
        out[key] = v;
      }
    }
    if (Object.keys(out).length === 0) {
      throw TBM.error("BAD_REQUEST", "newProperties 为空：没有任何要修改的属性");
    }
    return out;
  },

  /**
   * messages.move → {}。
   *
   * 本扩展是 MV2，schema 允许第二个参数是 MailFolder 对象或 MailFolderId；
   * getFolder() 对字符串走 `{folderId}`。宿主已经用 folders.resolve 拿到 id，这里只认字符串 id，
   * 免得宿主传半截对象时 TB 抛一个难读的 JSON 序列化错。
   */
  async move({ messageIds, folderId } = {}) {
    const ids = TBM.messages.assertIds(messageIds, "messages.move");
    if (typeof folderId !== "string" || folderId.trim() === "") {
      throw TBM.error("BAD_REQUEST", "缺少 folderId（先用 folders.resolve 解析路径）");
    }
    try {
      await messenger.messages.move(ids, folderId);
    } catch (e) {
      throw toWriteError("messages.move", e);
    }
    return {};
  },

  /**
   * messages.delete → {}。
   *
   * **只传 messageIds，不传第二个参数**：delete 的 options 里有永久删除开关，
   * 传了就等于把「不可恢复」交给调用方，而本桥的定位是「v1 全部可恢复」。
   * 不传 = 按账户的删除设置执行（多数账户是移入回收站）。
   */
  async remove({ messageIds } = {}) {
    const ids = TBM.messages.assertIds(messageIds, "messages.delete");
    try {
      await messenger.messages.delete(ids);
    } catch (e) {
      throw toWriteError("messages.delete", e);
    }
    return {};
  },

  /**
   * saveMessage 回包的 id 归一化。
   *
   * 只到 null 为止：TB 给什么类型就回什么类型（真机为 number），
   * 宿主据此做「拿到的 id 原样回传即可用」的闭环；这里转字符串会让回传路径失效。
   */
  savedMessageDto(m) {
    const id = m && m.id;
    return {
      id: typeof id === "string" || typeof id === "number" ? id : null,
      folderPath: m && m.folder && typeof m.folder.path === "string" ? m.folder.path : null,
    };
  },

  /** 写操作的 id 列表护栏：非空、≤100、每项都是非空字符串或有限数字（原样返回）。 */
  /** 邮件头字段（地址、主题）不允许出现 CR/LF：挡住头注入，也拦住把多地址塞进一个字符串。 */
  assertHeaderValue(value, field) {
    if (typeof value !== "string" || value.length === 0) {
      throw TBM.error("BAD_REQUEST", `send_message: ${field} 必须是非空字符串`);
    }
    if (/[\r\n]/.test(value)) {
      throw TBM.error("BAD_REQUEST", `send_message: ${field} 不能包含换行`);
    }
    return value;
  },

  /** 地址列表校验：数组、每项非空无换行、可选非空约束；返回副本。 */
  assertAddressList(list, field, opts = {}) {
    if (list == null && !opts.required) return [];
    if (!Array.isArray(list)) {
      throw TBM.error("BAD_REQUEST", `send_message: ${field} 必须是字符串数组`);
    }
    if (opts.required && list.length === 0) {
      throw TBM.error("BAD_REQUEST", `send_message: ${field} 至少要有 1 个地址`);
    }
    return list.map((item) => TBM.messages.assertHeaderValue(item, `${field}[]`));
  },

  /** messages.sendMessage 的入参白名单化 + 校验（宿主之外也可能有调用方）。 */
  assertSendDetails(details) {
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      throw TBM.error("BAD_REQUEST", "send_message: 缺少 details");
    }
    const allowed = new Set(["to", "cc", "bcc", "subject", "body", "is_html"]);
    for (const k of Object.keys(details)) {
      if (!allowed.has(k)) {
        throw TBM.error("BAD_REQUEST", `send_message: 不支持的字段 ${k}`);
      }
    }
    const to = TBM.messages.assertAddressList(details.to, "to", { required: true });
    const cc = TBM.messages.assertAddressList(details.cc, "cc");
    const bcc = TBM.messages.assertAddressList(details.bcc, "bcc");
    if (to.length + cc.length + bcc.length > TBM.MAX_SEND_ADDRESSES) {
      throw TBM.error("BAD_REQUEST", `send_message: 收件人总数（to+cc+bcc）最多 ${TBM.MAX_SEND_ADDRESSES} 个`);
    }
    if (typeof details.subject !== "string") {
      throw TBM.error("BAD_REQUEST", "send_message: 缺少 subject（可以是空串，但必须是字符串）");
    }
    if (/[\r\n]/.test(details.subject)) {
      throw TBM.error("BAD_REQUEST", "send_message: subject 不能包含换行");
    }
    if (typeof details.body !== "string") {
      throw TBM.error("BAD_REQUEST", "send_message: 缺少 body（必须是字符串）");
    }
    if (details.is_html != null && typeof details.is_html !== "boolean") {
      throw TBM.error("BAD_REQUEST", "send_message: is_html 必须是 boolean");
    }
    return {
      to,
      cc,
      bcc,
      subject: details.subject,
      body: details.body,
      is_html: details.is_html === true,
    };
  },

  /**
   * 按 TB 159 的 NewMessageDetails 形状组装（Task 0 探测结论）：
   * 纯文本走 plainTextBody + isPlainText:true；HTML 走 body + isPlainText:false。
   */
  buildSendDetails(a) {
    const d = { to: a.to.slice(), subject: a.subject };
    if (a.cc.length > 0) d.cc = a.cc.slice();
    if (a.bcc.length > 0) d.bcc = a.bcc.slice();
    if (a.is_html) {
      d.body = a.body;
      d.isPlainText = false;
    } else {
      d.plainTextBody = a.body;
      d.isPlainText = true;
    }
    return d;
  },

  /**
   * 直接发信（不弹撰写窗口、不经过草稿箱）。
   * 不传 options.mode：让 TB 按在线/离线自己选（在线 sendNow、离线 sendLater 进发件箱）。
   * 返回 {delivered:"submitted"|"queued", queued_to_outbox, message_id?}。
   */
  async sendMessage(args) {
    // messages.send 是 TB 的 OptionalOnlyPermission：未授权时 messenger.messages 上没有 sendMessage 方法。
    // 先判存在性，否则会退化成 INTERNAL「不是函数」，模型与用户都看不出该去选项页授权。
    if (typeof messenger.messages.sendMessage !== "function") {
      throw TBM.error(
        "PERMISSION_DENIED",
        "尚未授予发信权限（messages.send）：请在 Thunderbird 扩展选项页勾选「发送邮件（直接发出）」并在弹窗中选择允许",
      );
    }
    const a = TBM.messages.assertSendDetails(args);
    const details = TBM.messages.buildSendDetails(a);
    let raw;
    try {
      raw = await messenger.messages.sendMessage(details);
    } catch (e) {
      throw toSendError(e);
    }
    const mode = raw && typeof raw.mode === "string" ? raw.mode : "";
    if (mode !== "sendNow" && mode !== "sendLater") {
      throw TBM.error("INTERNAL", "messages.sendMessage 未返回预期的 mode（契约已变）");
    }
    const queued = mode === "sendLater";
    const out = { delivered: queued ? "queued" : "submitted", queued_to_outbox: queued };
    let id = raw.headerMessageId;
    if (id == null && Array.isArray(raw.messages) && raw.messages.length > 0 && raw.messages[0]) {
      id = raw.messages[0].id;
    }
    if (typeof id === "string" || typeof id === "number") out.message_id = id;
    return out;
  },

  assertIds(messageIds, op) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw TBM.error("BAD_REQUEST", `${op}: messageIds 不能为空`);
    }
    if (messageIds.length > TBM.MAX_WRITE_IDS) {
      throw TBM.error("BAD_REQUEST", `${op}: messageIds 最多 ${TBM.MAX_WRITE_IDS} 条`);
    }
    for (const id of messageIds) {
      TBM.messages.assertMessageId(id, `${op}.messageIds`);
    }
    // slice 后**不做任何逐项转换**：number 仍是 number
    return messageIds.slice();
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
  "messages.update": (args) => TBM.messages.update(args),
  "messages.move": (args) => TBM.messages.move(args),
  "messages.delete": (args) => TBM.messages.remove(args),
  "messages.saveMessage": (args) => TBM.messages.saveMessage(args),
  "messages.tags.list": (args) => TBM.messages.tagsList(args),
  "messages.sendMessage": (args) => TBM.messages.sendMessage(args),
});
