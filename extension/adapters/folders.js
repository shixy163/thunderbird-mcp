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
   * 用户给的可能是一个 folder.id、完整 path、"/账号名/收件箱" 或纯名称。
   * 依次尝试：id 精确 → path 精确 → 多段包含匹配；多命中即 BAD_REQUEST，不猜。
   */
  async resolve({ path } = {}) {
    const wanted = typeof path === "string" ? path.trim() : "";
    if (!wanted) throw TBM.error("BAD_REQUEST", "缺少 path");

    const accounts = await TBM.folders.list({ includeSubFolders: true });
    const flat = TBM.folders.flatten(accounts);

    const byId = flat.find((f) => f.id === wanted);
    if (byId) return byId;

    const target = TBM.folders.normalizePath(wanted);
    const byPath = flat.find((f) => TBM.folders.normalizePath(f.path) === target);
    if (byPath) return byPath;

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
