/* global messenger, TBM */
// 脚本加载顺序的第 4 个（在 rpc.js 之后、background.js 之前）。
//
// ⚠️ Task 6 占位文件：messages.* 的适配器由 Task 6 实现（query/continueList/getFull/tags.list）
//    与 Task 7/8（附件、写操作）实现。现在必须先占位注册，原因是两条硬约束：
//    1) manifest.background.scripts 已引用本文件，文件缺失会导致整个扩展加载失败；
//    2) tests/ops-coverage.test.ts 要求「宿主 ALLOWED_OPS ⊆ 扩展注册表」，
//       否则宿主能发起、扩展却回 BAD_REQUEST。
//    占位实现只回 INTERNAL（"尚未实现"），不返回任何伪造数据；Task 6 用真实映射替换本文件内容。
var TBM = globalThis.TBM || (globalThis.TBM = {});

function notImplemented(op) {
  return TBM.error("INTERNAL", `${op} 尚未实现（由后续任务补齐）`);
}

Object.assign(TBM.handlers, {
  "messages.query": () => {
    throw notImplemented("messages.query");
  },
  "messages.continueList": () => {
    throw notImplemented("messages.continueList");
  },
  "messages.getFull": () => {
    throw notImplemented("messages.getFull");
  },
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
  "messages.tags.list": () => {
    throw notImplemented("messages.tags.list");
  },
});
