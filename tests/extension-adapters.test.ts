import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * 扩展适配器的行为护栏（node:vm 里执行真实的 extension/*.js + 假 messenger）。
 * 只覆盖 review 提出的两条回归：
 *  1) folders.resolve 的 byPath 在多账号同路径（/INBOX）时不得静默取第一个；
 *  2) contacts.quickSearch 必须用对象形态并显式 includeRemote:false（排除 LDAP/CardDAV）。
 */

const EXT_DIR = path.resolve(import.meta.dirname, "..", "extension");
const ADAPTER_FILES = ["rpc.js", "adapters/folders.js", "adapters/contacts.js"];

type AnyTbm = any;

function loadExtension(messenger: any, files: string[] = ADAPTER_FILES): AnyTbm {
  const sandbox: any = { messenger, console };
  vm.createContext(sandbox);
  for (const rel of files) {
    const file = path.join(EXT_DIR, rel);
    vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  }
  return sandbox.TBM;
}

function folder(id: string, fp: string, name: string) {
  return { id, path: fp, name, type: "folder", specialUse: [], subFolders: [] };
}

function account(id: string, name: string, folders: any[]) {
  return { id, name, type: "imap", folders };
}

/** 两个账号各有 /INBOX（TB 的 path 是账号内路径，这是真实形态）。 */
function twoAccountMessenger() {
  return {
    accounts: {
      list: async () => [
        account("acc-work", "work", [folder("f-work-inbox", "/INBOX", "Inbox")]),
        account("acc-home", "home", [folder("f-home-inbox", "/INBOX", "Inbox")]),
      ],
    },
  };
}

test("folders.resolve: 多个账号都有 /INBOX 时抛 BAD_REQUEST，不静默取第一个", async () => {
  const TBM = loadExtension(twoAccountMessenger());
  await assert.rejects(
    () => TBM.folders.resolve({ path: "/INBOX" }),
    (e: any) => {
      assert.equal(e.code, "BAD_REQUEST");
      assert.match(e.message, /多个账号下同名/);
      // 候选必须带账号名，模型才能加限定重试
      assert.match(e.message, /work/);
      assert.match(e.message, /home/);
      return true;
    },
  );
});

test("folders.resolve: 加账号名限定重试能唯一命中（多命中不是死路）", async () => {
  const TBM = loadExtension(twoAccountMessenger());
  const hit = await TBM.folders.resolve({ path: "home/INBOX" });
  assert.equal(hit.id, "f-home-inbox");
});

test("folders.resolve: 只有单个账号时 /INBOX 仍正常返回（不过度报错）", async () => {
  const messenger = {
    accounts: { list: async () => [account("acc-only", "only", [folder("f-inbox", "/INBOX", "Inbox")])] },
  };
  const TBM = loadExtension(messenger);
  const hit = await TBM.folders.resolve({ path: "/INBOX" });
  assert.equal(hit.id, "f-inbox");
  assert.equal(hit.accountName, "only");
});

test("folders.resolve: folder.id 精确命中优先于 path 匹配", async () => {
  const TBM = loadExtension(twoAccountMessenger());
  const hit = await TBM.folders.resolve({ path: "f-home-inbox" });
  assert.equal(hit.accountName, "home");
});

test("folders.resolve: 0 命中仍走原有的 FOLDER_NOT_FOUND", async () => {
  const TBM = loadExtension(twoAccountMessenger());
  await assert.rejects(
    () => TBM.folders.resolve({ path: "/NO_SUCH_FOLDER" }),
    (e: any) => e.code === "FOLDER_NOT_FOUND",
  );
});

test("pickUniqueByPath: one / none / ambiguous 三态（纯函数，含大小写与尾斜杠归一）", () => {
  const TBM = loadExtension({});
  const mk = (accountName: string, id: string) => ({ id, accountName, path: "/INBOX" });
  const a = mk("work", "a");
  const b = mk("home", "b");

  const one = TBM.folders.pickUniqueByPath([a, { id: "c", path: "/Sent" }], "/inbox/");
  assert.equal(one.kind, "one");
  assert.equal(one.folder.id, "a");

  assert.equal(TBM.folders.pickUniqueByPath([a], "/Sent").kind, "none");
  // 空 needle 不能命中任何 path 为 "/" 的根文件夹
  assert.equal(TBM.folders.pickUniqueByPath([{ id: "root", path: "/" }], "/").kind, "none");

  const ambiguous = TBM.folders.pickUniqueByPath([a, b], "/INBOX");
  assert.equal(ambiguous.kind, "ambiguous");
  assert.deepEqual(
    Array.from(ambiguous.matches, (f: any) => f.id),
    ["a", "b"],
  );
});

test("contacts.quickSearch: 对象形态 + 显式 includeRemote:false，且不传不存在的 includeSubFolders", async () => {
  const calls: any[] = [];
  const messenger = {
    contacts: {
      quickSearch: async (...args: any[]) => {
        calls.push(args);
        return [{ type: "contact", id: "c1", properties: { DisplayName: "张三", PrimaryEmail: "z@example.com" } }];
      },
    },
  };
  const TBM = loadExtension(messenger);
  const out = await TBM.contacts.search({ query: "张三" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], undefined, "parentId 必须省略（= 搜索全部通讯录）");
  assert.deepEqual({ ...calls[0][1] }, { searchString: "张三", includeRemote: false });
  assert.equal("includeSubFolders" in calls[0][1], false, "includeSubFolders 不在 MV2 QueryInfo schema 里");
  assert.equal(out[0].display_name, "张三");
  assert.deepEqual(Array.from(out[0].emails), ["z@example.com"]);
});

test("contacts.quickSearch: limit 生效（先截断，不多查不多返）", async () => {
  const messenger = {
    contacts: {
      quickSearch: async () =>
        Array.from({ length: 5 }, (_, i) => ({ type: "contact", id: `c${i}`, properties: { DisplayName: `n${i}` } })),
    },
  };
  const TBM = loadExtension(messenger);
  const out = await TBM.contacts.search({ query: "n", limit: 2 });
  assert.equal(out.length, 2);
  assert.deepEqual(
    Array.from(out, (c: any) => c.id),
    ["c0", "c1"],
  );
});
