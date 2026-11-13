/* global messenger, TBM */
// contacts.quickSearch / contacts.get —— 只做 messenger.* 到 DTO 的映射。
var TBM = globalThis.TBM || (globalThis.TBM = {});

TBM.contacts = {
  /**
   * 用 quickSearch 的「字符串形态」查询：TB 只有在 queryInfo 是字符串时才会把
   * includeLocal/includeRemote/includeReadOnly/includeReadWrite 全填 true；
   * 传对象而漏掉这四个开关会让每个通讯录都被过滤掉、静默返回空数组。
   * parentId 省略 = 搜索全部通讯录（TB 的 quickSearch parentId 可选）。
   */
  async search({ query = "", limit = 10 } = {}) {
    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 10;
    const nodes = await messenger.contacts.quickSearch(undefined, String(query));
    const out = [];
    for (const c of nodes || []) {
      if (!c || c.type !== "contact") continue;
      out.push(TBM.contacts.toDto(c));
      if (out.length >= max) break;
    }
    return out;
  },

  /** 属性名是 TB 的 abCard 扁平名（VCardUtils.toPropertyMap 的键），不是 vCard 原始名。 */
  toDto(c) {
    const p = (c && c.properties) || {};
    const display = p.DisplayName || [p.FirstName, p.LastName].filter(Boolean).join(" ");
    return {
      id: c.id,
      display_name: display || "",
      emails: [p.PrimaryEmail, p.SecondEmail].filter(Boolean),
      organization: p.Company || undefined,
      phone: p.WorkPhone || p.CellularNumber || undefined,
    };
  },

  async get({ id } = {}) {
    if (typeof id !== "string" || id === "") throw TBM.error("BAD_REQUEST", "缺少 id");
    let node;
    try {
      node = await messenger.contacts.get(id);
    } catch (e) {
      // TB 对不存在的联系人只抛通用 ExtensionError("contact with id=... could not be found.")，
      // 没有结构化 code，只能认这段文案；其它异常原样抛出交给 dispatch 归一化。
      const msg = String((e && e.message) || e);
      if (/could not be found/i.test(msg)) throw TBM.error("MESSAGE_NOT_FOUND", `联系人未找到: ${id}`);
      throw e;
    }
    if (!node) throw TBM.error("MESSAGE_NOT_FOUND", `联系人未找到: ${id}`);
    return TBM.contacts.toDto(node);
  },
};
