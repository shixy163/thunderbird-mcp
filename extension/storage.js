/* global browser, TBM */
// 脚本加载顺序的第 2 个（紧跟在 rpc.js 之后、adapters 之前）。
//
// 工具开关的唯一真相源：`browser.storage.local["toolSwitches"]`。
// 宿主（MCP 服务）只在内存里保存它的只读快照，不落盘；扩展每次读取都按
// 「默认值补齐 → 丢弃未知键 → 只收 boolean」归一化，损坏的数据不会让开关失真。
var TBM = globalThis.TBM || (globalThis.TBM = {});

/** 与 src/bridge/settings.ts 的 TOOL_NAMES 严格一致（顺序即展示顺序：读 → 写 → 发送）。 */
TBM.TOOL_NAMES = [
  "search_messages",
  "get_message",
  "get_attachment",
  "list_folders",
  "search_addressbook",
  "create_draft",
  "move_message",
  "mark_read",
  "set_tags",
  "delete_message",
  "send_message",
];

/** 默认 10 开 1 关：send_message 默认禁用。 */
TBM.DEFAULT_SWITCHES = {
  search_messages: true,
  get_message: true,
  get_attachment: true,
  list_folders: true,
  search_addressbook: true,
  create_draft: true,
  move_message: true,
  mark_read: true,
  set_tags: true,
  delete_message: true,
  send_message: false,
};

TBM.storageKey = "toolSwitches";

function localArea() {
  if (typeof browser !== "undefined" && browser && browser.storage && browser.storage.local) {
    return browser.storage.local;
  }
  if (typeof messenger !== "undefined" && messenger && messenger.storage && messenger.storage.local) {
    return messenger.storage.local;
  }
  throw TBM.error("INTERNAL", "storage.local 不可用");
}

/** 归一化：以默认值为底，只接受已知键的 boolean 值，其余键忽略。 */
function normalize(raw) {
  const out = {};
  for (const name of TBM.TOOL_NAMES) out[name] = TBM.DEFAULT_SWITCHES[name];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const name of TBM.TOOL_NAMES) {
    if (typeof raw[name] === "boolean") out[name] = raw[name];
  }
  return out;
}

function assertKnown(name) {
  if (!TBM.TOOL_NAMES.includes(name)) {
    throw TBM.error("BAD_REQUEST", "未知工具名: " + String(name));
  }
}

function writeAll(tools) {
  return localArea()
    .set({ [TBM.storageKey]: tools })
    .then(() => tools);
}

TBM.storage = {
  /** 读取归一化后的完整开关对象（永远是 11 个 boolean，返回新对象）。 */
  async read() {
    let stored;
    try {
      const raw = await localArea().get(TBM.storageKey);
      stored = raw && typeof raw === "object" ? raw[TBM.storageKey] : undefined;
    } catch (e) {
      return normalize(undefined);
    }
    return normalize(stored);
  },

  /** 改单个开关，整对象写回。返回写入后的完整对象。 */
  async setToolSwitch(name, value) {
    assertKnown(name);
    if (typeof value !== "boolean") {
      throw TBM.error("BAD_REQUEST", "开关值必须是 boolean");
    }
    const current = await TBM.storage.read();
    current[name] = value;
    return writeAll(current);
  },

  /** 全部启用 / 全部停用。 */
  async setAll(value) {
    if (typeof value !== "boolean") {
      throw TBM.error("BAD_REQUEST", "开关值必须是 boolean");
    }
    const next = {};
    for (const name of TBM.TOOL_NAMES) next[name] = value;
    return writeAll(next);
  },

  /** 恢复默认（10 开 1 关）。 */
  async resetDefaults() {
    return writeAll(normalize(undefined));
  },
};
