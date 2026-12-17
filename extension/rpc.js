/* global messenger, TBM */
// 脚本加载顺序的第 1 个（见 manifest.background.scripts）：必须最先建好 TBM.handlers，
// 后面的 adapter 都用 Object.assign(TBM.handlers, ...) 往里注册。
var TBM = globalThis.TBM || (globalThis.TBM = {});

// 与宿主 src/protocol/errors.ts 的 ERROR_CODES 严格一致。
// 扩展只允许回这 10 个码，其它（含 adapter 自己乱写的）一律降级为 INTERNAL。
TBM.ERROR_CODES = [
  "THUNDERBIRD_NOT_CONNECTED",
  "THUNDERBIRD_TIMEOUT",
  "FOLDER_NOT_FOUND",
  "MESSAGE_NOT_FOUND",
  "UNKNOWN_TAG",
  "PERMISSION_DENIED",
  "ATTACHMENT_TOO_LARGE",
  "BAD_REQUEST",
  "TOOL_DISABLED",
  "INTERNAL",
];

TBM.error = function error(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
};

TBM.handlers = {
  "accounts.list": (args) => TBM.folders.list(args),
  "folders.resolve": (args) => TBM.folders.resolve(args),
  "contacts.quickSearch": (args) => TBM.contacts.search(args),
  "contacts.get": (args) => TBM.contacts.get(args),
  "settings.get": () => TBM.storage.read().then((tools) => ({ tools })),
};

/**
 * 错误归一化：code 必须落在宿主白名单里，否则 INTERNAL。
 * adapter 只负责把 TB 的错误翻译成 10 个码之一；翻译不出来就不要猜，走 INTERNAL。
 */
TBM.normalizeError = function normalizeError(e) {
  const raw = e && typeof e.code === "string" ? e.code : "";
  const code = TBM.ERROR_CODES.includes(raw) ? raw : "INTERNAL";
  const message = e && e.message ? String(e.message) : String(e);
  return { code, message };
};

/** 唯一的 req 入口：只认 {t:"req"}，返回 {t:"res"}；永不 reject。 */
TBM.dispatch = async function dispatch(req) {
  const id = req && typeof req.id === "string" ? req.id : "";
  if (!req || typeof req.op !== "string" || req.op === "") {
    return { t: "res", id, ok: false, code: "BAD_REQUEST", message: "req 缺少 op" };
  }
  const handler = TBM.handlers[req.op];
  if (typeof handler !== "function") {
    return { t: "res", id, ok: false, code: "BAD_REQUEST", message: "未知 op: " + req.op };
  }
  try {
    const args = req.args && typeof req.args === "object" ? req.args : {};
    return { t: "res", id, ok: true, data: await handler(args) };
  } catch (e) {
    const { code, message } = TBM.normalizeError(e);
    return { t: "res", id, ok: false, code, message };
  }
};
