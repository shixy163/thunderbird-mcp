/* global messenger, TBM */
// accounts.list / folders.resolve —— 只做 messenger.* 到 DTO 的映射，不做业务判断。
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.folders = {
  /**
   * accounts.list：返回 [{id,name,type,folders:[...]}]。
   * account 传 id 或账号名时只返回该账号（兼容宿主透传的用户输入）。
   */
  async list({ account, includeSubFolders = true } = {}) {
    const accounts = (await messenger.accounts.list(includeSubFolders !== false)) || [];
    const wanted = account ? accounts.filter((a) => a.id === account || a.name === account) : accounts;
    return wanted.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      folders: TBM.folders.childrenOf(a).map((f) => TBM.folders.toDto(f, a)),
    }));
  },

  /**
   * MV2 下 accounts.list(true) 会同时填充废弃的 folders 和 rootFolder.subFolders，
   * 两个都兼容（schema 里 folders 允许为 null）。
   */
  childrenOf(account) {
    if (account && Array.isArray(account.folders)) return account.folders;
    const root = account && account.rootFolder;
    if (root && Array.isArray(root.subFolders)) return root.subFolders;
    return [];
  },

  toDto(f, account) {
    return {
      id: f.id,
      accountId: f.accountId || (account && account.id),
      accountName: account && account.name,
      name: f.name,
      path: f.path,
      // MV2 的 specialUse 是数组；老构建给字符串时也归一化成数组
      specialUse: Array.isArray(f.specialUse) ? f.specialUse.slice() : f.specialUse ? [f.specialUse] : [],
      type: f.type,
      subFolders: (f.subFolders || []).map((c) => TBM.folders.toDto(c, account)),
    };
  },

  /** 把账号树摊平成文件夹列表（DFS，防重复访问同一 id）。 */
  flatten(accounts) {
    const out = [];
    const seen = new Set();
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (!n || (n.id && seen.has(n.id))) continue;
        if (n.id) seen.add(n.id);
        out.push(n);
        if (n.subFolders) walk(n.subFolders);
      }
    };
    for (const a of accounts || []) walk(a.folders);
    return out;
  },

  /**
   * byPath 的纯判定（不读全局 messenger，便于单测）。
   * TB 的 folder.path 是**账号内**路径（不含账号名），INBOX/Sent/Drafts 在每个账号下都相同，
   * 所以精确匹配也可能多命中；此时绝不取第一个，交给上层报 BAD_REQUEST 让调用方加账号限定。
   * 返回 {kind:"one", folder} | {kind:"none"} | {kind:"ambiguous", matches}。
   */
  pickUniqueByPath(candidates, needle) {
    const target = TBM.folders.normalizePath(needle);
    if (!target) return { kind: "none" };
    const matches = (candidates || []).filter((f) => TBM.folders.normalizePath(f && f.path) === target);
    if (matches.length === 1) return { kind: "one", folder: matches[0] };
    if (matches.length === 0) return { kind: "none" };
    return { kind: "ambiguous", matches };
  },

  /** 多命中时的候选摘要：带账号名，模型据此加限定重试。 */
  describeCandidates(matches, limit = 5) {
    return matches
      .slice(0, limit)
      .map((f) => `${f.path || "?"} (账号: ${f.accountName || f.accountId || "?"})`)
      .join(", ");
  },

  /**
   * 用户给的可能是一个 folder.id、完整 path、"/账号名/收件箱" 或纯名称。
   * 依次尝试：id 精确 → path 精确（必须唯一）→ 多段包含匹配；多命中即 BAD_REQUEST，不猜。
   */
  async resolve({ path } = {}) {
    const wanted = typeof path === "string" ? path.trim() : "";
    if (!wanted) throw TBM.error("BAD_REQUEST", "缺少 path");

    const accounts = await TBM.folders.list({ includeSubFolders: true });
    const flat = TBM.folders.flatten(accounts);

    const byId = flat.find((f) => f.id === wanted);
    if (byId) return byId;

    const byPath = TBM.folders.pickUniqueByPath(flat, wanted);
    if (byPath.kind === "one") return byPath.folder;
    if (byPath.kind === "ambiguous") {
      // path 不含账号名，多账号下 "/INBOX" 必然重名：静默返回第一个账号会改错邮箱。
      throw TBM.error(
        "BAD_REQUEST",
        `路径 "${wanted}" 在多个账号下同名，请加上账号名重试（候选: ${TBM.folders.describeCandidates(byPath.matches)}）`,
      );
    }

    const needles = wanted
      .split("/")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const hits = flat.filter((f) => {
      const hay = [f.path, f.name, f.accountName].concat(f.specialUse || []).filter(Boolean).join("/").toLowerCase();
      return needles.every((n) => hay.includes(n));
    });

    if (hits.length === 1) return hits[0];
    if (hits.length === 0) throw TBM.error("FOLDER_NOT_FOUND", `文件夹未找到: ${wanted}`);
    const candidates = hits.slice(0, 5).map((h) => h.path).join(", ");
    throw TBM.error("BAD_REQUEST", `文件夹匹配到多个: ${candidates}`);
  },

  normalizePath(p) {
    return String(p || "")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
  },
};
