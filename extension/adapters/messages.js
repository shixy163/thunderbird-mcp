/* global messenger, TBM */
// 脚本加载顺序的第 4 个（在 rpc.js 之后、background.js 之前）。
//
// 本文件分两部分：
//   读能力（Task 6）：messages.query / continueList / abortList / getFull / tags.list —— 真实实现
//   写能力（Task 7/8）：附件、update/move/delete/saveMessage —— 仍是占位，只回 INTERNAL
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
};

Object.assign(TBM.handlers, {
  "messages.query": (args) => TBM.messages.query(args),
  "messages.continueList": (args) => TBM.messages.continueList(args),
  "messages.abortList": (args) => TBM.messages.abortList(args),
  "messages.getFull": (args) => TBM.messages.getFull(args),
  "messages.listAttachments": () => {
    throw notImplemented("messages.listAttachments");
  },
  "messages.getAttachmentFile": () => {
    throw notImplemented("messages.getAttachmentFile");
  },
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
