import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import {
  asMessageId,
  createDraftSchema,
  deleteMessageSchema,
  markReadSchema,
  MAX_IDS,
  moveMessageSchema,
  setTagsSchema,
  type MessageId,
} from "./schemas.ts";
import { toErrorResult, type ToolResult } from "./read.ts";

export { MAX_IDS };

/**
 * 写能力工具层：`create_draft` / `move_message` / `mark_read` / `set_tags` / `delete_message`。
 *
 * 这一层只做两件事：
 *   1) 参数映射与校验（工具入参 → 扩展 op 的 args）
 *   2) 结果归一化（扩展 DTO → 契约字段）
 * 不猜用户意图、不做批量策略、不重试。
 *
 * 产品底线（写死在代码里，不靠评审记忆）：
 *  - **没有**发信能力：本文件不出现任何发信 op，manifest 也没有发信权限；
 *  - 删信只进回收站/按账户设置：delete 请求里**只有** messageIds，不带 options；
 *  - `ids` 空数组或超过 `MAX_IDS` 一律 `BAD_REQUEST`——静默「成功改了 0 封」会让模型
 *    以为操作已完成，比报错危险得多；
 *  - 未知标签不静默丢弃：部分未知回 `unknown_tags`，全部未知回 `UNKNOWN_TAG`。
 */

/** move/delete 可能要等 IMAP 上传或服务端删除，10s 默认超时远远不够。 */
const BULK_WRITE_TIMEOUT_MS = 60_000;
/** 存草稿要落盘 + （IMAP）APPEND 上传。 */
const SAVE_DRAFT_TIMEOUT_MS = 30_000;
/** 单封属性更新是本地标记 + 一次同步，15s 足够；逐封循环时不能每封都等 30s。 */
const UPDATE_TIMEOUT_MS = 15_000;
/** 读标签列表只是本地配置。 */
const TAGS_TIMEOUT_MS = 10_000;

export type IdInput = ReadonlyArray<string | number>;

export type DraftInput = {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body_text: string;
  body_html?: string;
  is_plain_text?: boolean;
};

/**
 * id 列表校验：非空、≤ MAX_IDS、每项必须是可用的邮件 id。
 *
 * 刻意接受 number 且**不归一化成字符串**：真机 TB 159 回的 id 就是 number，
 * 转成 string 再发回 TB 是没验证过的路径（可能 Message not found），
 * 等于用一个新故障换掉旧的「类型不匹配」。拿到的 id 原样透传。
 */
export function validateIds(ids: unknown): MessageId[] {
  if (!Array.isArray(ids)) {
    throw new BridgeError("BAD_REQUEST", "ids 必须是数组");
  }
  if (ids.length === 0) {
    throw new BridgeError("BAD_REQUEST", "ids 不能为空（不会把「改 0 封」当成功）");
  }
  if (ids.length > MAX_IDS) {
    throw new BridgeError("BAD_REQUEST", `ids 最多 ${MAX_IDS} 条（收到 ${ids.length} 条），请拆成多次调用`);
  }
  const out: MessageId[] = [];
  for (const raw of ids) {
    const id = asMessageId(raw);
    if (id === null) throw new BridgeError("BAD_REQUEST", "ids 里不能有空值或非字符串/非数字");
    out.push(id);
  }
  return out;
}

/**
 * 工具入参 → `messages.saveMessage` 的 `details`（TB 的 NewMessageDetails）。
 *
 * 纯文本/HTML 的判定：
 *  - 给了 `body_html` 且没显式 `is_plain_text` → 按 HTML 存（`body` + `isPlainText:false`）；
 *  - 否则按纯文本存（`plainTextBody` + `isPlainText:true`）。
 *
 * HTML 模式下**不带** `plainTextBody`：TB 的取值是 `plainTextBody || body`（isPlainText=true 时），
 * 两条正文同时存在会让「这封草稿到底存成了什么」在回包里看不出来。
 * 显式 `is_plain_text:false` 却没给 `body_html` 直接拒——否则 TB 会存出一封正文为空的草稿。
 */
export function buildDraftDetails(input: DraftInput): Record<string, unknown> {
  const details: Record<string, unknown> = {
    to: cleanAddresses(input?.to),
    cc: cleanAddresses(input?.cc),
    bcc: cleanAddresses(input?.bcc),
    subject: typeof input?.subject === "string" ? input.subject : "",
  };

  const html = typeof input?.body_html === "string" && input.body_html !== "" ? input.body_html : "";
  const plain = typeof input?.body_text === "string" ? input.body_text : "";
  const explicit = input?.is_plain_text;
  const wantPlain = explicit === undefined || explicit === null ? html === "" : explicit === true;

  if (wantPlain) {
    details.plainTextBody = plain;
    details.isPlainText = true;
  } else {
    if (!html) {
      throw new BridgeError("BAD_REQUEST", "is_plain_text=false 时必须同时提供 body_html");
    }
    details.body = html;
    details.isPlainText = false;
  }
  return details;
}

function cleanAddresses(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
}

/**
 * 标签名/key → TB 的 tag key。
 *
 * 为什么必须映射：`messages.update` 用 `MailServices.tags.isValidKey` 过滤标签，
 * **未知/名字形态的标签会被静默丢弃**（ext-messages.js 的 update），
 * 不映射就等于让 set_tags 静默失效。
 *
 * 匹配分两级（顺序有意义）：
 *  1) **精确大小写**匹配 key 或显示名——调用方把 key 原样抄回来时必须命中它指定的那一个；
 *  2) 精确未命中才退回大小写不敏感匹配（`Work` / `work` 都能命中用户只建了一个的情况）。
 *
 * 为什么第 2 级要检测歧义：TB 允许同时存在 `Work` 与 `work` 两个标签，而它们折叠后同名。
 * 早期实现直接 `toLowerCase()` 建 Map，后写入的会**覆盖**先写入的，于是「打 A 标签」
 * 静默变成「打 B 标签」——回包说成功，用户看到标签错。这种情况必须报错，让调用方改用 key。
 */
function partitionTags(tags: string[], known: Array<{ key?: unknown; tag?: unknown }>) {
  const exact = new Map<string, string>();
  const folded = new Map<string, Set<string>>();
  const rememberFolded = (name: string, key: string) => {
    const f = name.toLowerCase();
    const set = folded.get(f) ?? new Set<string>();
    set.add(key);
    folded.set(f, set);
  };
  for (const k of known ?? []) {
    const key = typeof k?.key === "string" ? k.key : "";
    if (!key) continue;
    const label = typeof k.tag === "string" && k.tag ? k.tag : "";
    exact.set(key, key);
    if (label) exact.set(label, key);
    rememberFolded(key, key);
    if (label) rememberFolded(label, key);
  }

  const items: Array<{ input: string; key: string }> = [];
  const unknown: string[] = [];
  for (const raw of tags) {
    const input = String(raw);
    const trimmed = input.trim();
    const direct = exact.get(trimmed);
    if (direct) {
      items.push({ input, key: direct });
      continue;
    }
    const candidates = trimmed ? folded.get(trimmed.toLowerCase()) : undefined;
    if (!candidates || candidates.size === 0) {
      unknown.push(input);
      continue;
    }
    if (candidates.size > 1) {
      const keys = [...candidates].join(", ");
      throw new BridgeError(
        "UNKNOWN_TAG",
        `标签名有歧义: ${input}（大小写不敏感地匹配到多个不同标签: ${keys}），请改用 tag key 精确指定`,
      );
    }
    items.push({ input, key: [...candidates][0] });
  }
  return { items, unknown };
}

/** 只做「已知/未知」分区，保留调用方原文（用于回包）。 */
export function filterKnownTags(tags: string[], known: Array<{ key?: unknown; tag?: unknown }>) {
  const { items, unknown } = partitionTags(tags, known);
  return { known: items.map((i) => i.input), unknown };
}

/** 分区并映射成 TB 认的 tag key（去重，保持调用方顺序）。 */
export function toTagKeys(tags: string[], known: Array<{ key?: unknown; tag?: unknown }>) {
  const { items, unknown } = partitionTags(tags, known);
  const keys: string[] = [];
  for (const { key } of items) if (!keys.includes(key)) keys.push(key);
  return { keys, unknown };
}

/**
 * `messages.delete` 的 args。
 *
 * **只有 messageIds**：TB 的第二个参数是 options，里面带永久删除开关。
 * 本桥不提供「不可恢复」的能力，所以连这个键都不出现在请求体里——
 * 加一个 `options: {}` 就等于给以后的人留了塞开关的位置。
 */
export function buildDeleteArgs(ids: unknown): { messageIds: MessageId[] } {
  return { messageIds: validateIds(ids) };
}

/**
 * 单封草稿的文件夹路径。
 *
 * 字段名以**扩展（数据源）**为准：`extension/adapters/messages.js` 的 `saveMessage`
 * 回的是拍平的 `{id, folderPath}`，不是 TB 原始的 `{id, folder}`。宿主跟随数据源，
 * 同时保留嵌套 `folder.path` 兜底——将来扩展若改回 MessageHeader 原始形态，这里不会静默变 null。
 */
function pickDraftFolderPath(msg: Record<string, any>): string | null {
  if (typeof msg.folderPath === "string") return msg.folderPath;
  const nested = msg.folder;
  if (nested && typeof nested.path === "string") return nested.path;
  return null;
}

/** `messages.saveMessage` 的返回值 → 契约字段（TB 回的是 `{mode, messages[]}`）。 */
export function shapeSavedDraft(raw: unknown) {
  const r = (raw ?? {}) as Record<string, unknown>;
  const list = Array.isArray(r.messages) ? (r.messages as unknown[]) : null;
  if (!list) {
    throw new BridgeError("INTERNAL", "messages.saveMessage 未返回 messages 数组（扩展契约已变）");
  }
  const messages = list.map((m) => {
    const msg = (m ?? {}) as Record<string, any>;
    return {
      // 原样保留 TB 给的 id 类型（真机为 number）：「拿到就原样回传」的闭环靠这里
      id: typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null,
      folder_path: pickDraftFolderPath(msg),
    };
  });
  const first = messages[0];
  const out: Record<string, unknown> = {
    ok: true as const,
    mode: typeof r.mode === "string" ? r.mode : "draft",
    saved: messages.length,
    message_id: first ? first.id : null,
    draft_folder_path: first ? first.folder_path : null,
  };
  if (messages.length) out.messages = messages;
  if (!messages.length) {
    // TB 在 IMAP 账户上常常不返回 MessageHeader（草稿先 APPEND，分类是异步的）。
    // 不编路径，只告诉模型去哪儿看。
    out.note =
      "Thunderbird 没有回传草稿位置（IMAP 账户常见：草稿已保存，但消息分类晚于本次调用）。" +
      "请到默认账户的草稿箱确认；草稿不会自动发送。";
  } else if (!out.draft_folder_path) {
    // 有 MessageHeader 但没带 folder：同样不能编路径，且必须让调用方知道
    // 「草稿确实建了，只是不知道在哪」。没有这条 note，模型会把 null 当成失败。
    out.note =
      "草稿已创建，但 Thunderbird 没有回传所在文件夹，无法确定草稿位置；" +
      "请到默认账户的草稿箱确认（草稿不会自动发送）。";
  }
  return out;
}

export type UpdateFailure = { id: MessageId; code: string; message: string };

/**
 * 逐封 update（TB 的 update 只有单封接口）。
 *
 * 失败策略：**不中断、不吞**。把每封的结果分成 updated / failed 一起回给调用方，
 * 因为前 n 封可能已经改成功了——整体抛错会让模型以为一封都没改，从而重复操作；
 * 静默跳过又会让模型以为全改完了。唯一的例外是连接已断：继续循环只会白刷 100 次超时，
 * 剩下的直接标成「未尝试」。
 */
export async function updateEach(
  rpc: Pick<RpcClient, "request">,
  ids: MessageId[],
  newProperties: Record<string, unknown>,
  timeoutMs: number = UPDATE_TIMEOUT_MS,
): Promise<{ updated: MessageId[]; failed: UpdateFailure[]; firstError: BridgeError | null }> {
  const updated: MessageId[] = [];
  const failed: UpdateFailure[] = [];
  let firstError: BridgeError | null = null;

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    try {
      await rpc.request("messages.update", { messageId: id, newProperties }, timeoutMs);
      updated.push(id);
    } catch (e) {
      const err = toBridgeError(e);
      if (!firstError) firstError = err;
      failed.push({ id, code: err.code, message: err.message });
      if (err.code === "THUNDERBIRD_NOT_CONNECTED") {
        for (const rest of ids.slice(i + 1)) {
          failed.push({ id: rest, code: err.code, message: "未尝试：连接已断开" });
        }
        break;
      }
    }
  }
  return { updated, failed, firstError };
}

function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  return new BridgeError("INTERNAL", e instanceof Error ? e.message : String(e));
}

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function partialOf(failed: UpdateFailure[]) {
  return { partial: failed.length > 0, failed };
}

/** 已知标签的可读清单（错误消息里用），避免模型拿 UNKNOWN_TAG 却不知道有哪些标签。 */
function describeKnownTags(known: Array<{ key?: unknown; tag?: unknown }>): string {
  const names = known
    .map((k) => (typeof k?.tag === "string" && k.tag ? `${k.tag}(${String(k.key)})` : String(k?.key ?? "")))
    .filter(Boolean);
  return names.length ? `；可用标签: ${names.join(", ")}` : "；Thunderbird 当前没有配置任何标签";
}

export function registerWriteTools(mcp: McpServer, rpc: RpcClient): void {
  mcp.registerTool(
    "create_draft",
    {
      title: "创建草稿（不发送）",
      description:
        "在草稿箱静默创建一封草稿：不会发送，也不会弹出撰写窗口。用户需要自己在 Thunderbird 里打开并发送。" +
        "返回 draft_folder_path 是草稿所在文件夹；IMAP 账户可能回 null（Thunderbird 未回传位置），此时请到默认账户的草稿箱确认。",
      inputSchema: createDraftSchema,
    },
    async (args) => {
      try {
        const details = buildDraftDetails(args as DraftInput);
        const raw = await rpc.request(
          "messages.saveMessage",
          { details, options: { mode: "draft" } },
          SAVE_DRAFT_TIMEOUT_MS,
        );
        return okResult(shapeSavedDraft(raw));
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "move_message",
    {
      title: "移动邮件",
      description:
        `把邮件移动到指定文件夹（最多 ${MAX_IDS} 封）。先解析文件夹，解析不出唯一目标会报 FOLDER_NOT_FOUND/BAD_REQUEST。` +
        "移动到当前所在文件夹不会报错，只是什么也不会发生。" +
        "回包里的 requested/moved 都是**请求数**，不是实际移动数：Thunderbird 会对已在目标文件夹的邮件静默跳过。",
      inputSchema: moveMessageSchema,
    },
    async ({ ids, to_folder }) => {
      try {
        const messageIds = validateIds(ids);
        const wanted = typeof to_folder === "string" ? to_folder.trim() : "";
        if (!wanted) throw new BridgeError("BAD_REQUEST", "to_folder 不能为空");
        const folder = await rpc.request<{ id?: string; path?: string }>("folders.resolve", { path: wanted });
        const folderId = typeof folder?.id === "string" ? folder.id : "";
        if (!folderId) {
          throw new BridgeError("FOLDER_NOT_FOUND", `文件夹解析不出 id: ${wanted}`);
        }
        await rpc.request("messages.move", { messageIds, folderId }, BULK_WRITE_TIMEOUT_MS);
        // `moved` 是请求数：TB 对「已在目标文件夹」的邮件静默 continue，逐封核实需要
        // move 之后再查一次 header（额外 RPC + 竞态），不值得。如实把口径写进字段与描述里。
        return okResult({
          ok: true,
          requested: messageIds.length,
          moved: messageIds.length,
          folder_path: typeof folder?.path === "string" ? folder.path : wanted,
        });
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "mark_read",
    {
      title: "标记已读/未读",
      description:
        `设置邮件的已读状态（最多 ${MAX_IDS} 封）。Thunderbird 只提供单封接口，本工具逐封更新：` +
        "部分失败时 ok 仍为 true，具体见 failed（[].id=失败的邮件，可只对它们重试）。",
      inputSchema: markReadSchema,
    },
    async ({ ids, read }) => {
      try {
        const messageIds = validateIds(ids);
        const { updated, failed, firstError } = await updateEach(rpc, messageIds, { read: read === true });
        if (updated.length === 0) throw firstError ?? new BridgeError("INTERNAL", "没有任何邮件被更新");
        return okResult({ ok: true, updated: updated.length, ...partialOf(failed) });
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "set_tags",
    {
      title: "设置标签",
      description:
        `替换邮件的标签（不是追加；最多 ${MAX_IDS} 封）。标签可用名称或 key。` +
        "未知标签不会生效并原样列在 unknown_tags 里；全部未知时报 UNKNOWN_TAG 并列出可用标签。" +
        "空标签数组会被拒绝（清空标签是另一个动作，不做静默兜底）。",
      inputSchema: setTagsSchema,
    },
    async ({ ids, tags }) => {
      try {
        const messageIds = validateIds(ids);
        if (!Array.isArray(tags) || tags.length === 0) {
          throw new BridgeError("BAD_REQUEST", "tags 不能为空：本工具用于替换标签，不支持清空");
        }
        const known = await rpc.request<unknown>("messages.tags.list", {}, TAGS_TIMEOUT_MS);
        if (!Array.isArray(known)) {
          throw new BridgeError("INTERNAL", "messages.tags.list 返回了非数组（扩展契约已变）");
        }
        const { keys, unknown } = toTagKeys(tags, known);
        if (keys.length === 0) {
          throw new BridgeError("UNKNOWN_TAG", `没有匹配到任何已知标签: ${unknown.join(", ")}${describeKnownTags(known)}`);
        }
        const { updated, failed, firstError } = await updateEach(rpc, messageIds, { tags: keys });
        if (updated.length === 0) throw firstError ?? new BridgeError("INTERNAL", "没有任何邮件被更新");
        return okResult({
          ok: true,
          updated: updated.length,
          applied_tags: keys,
          unknown_tags: unknown,
          ...partialOf(failed),
        });
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "delete_message",
    {
      title: "删除邮件（按账户删除设置，通常进回收站）",
      description:
        `删除邮件（最多 ${MAX_IDS} 封）。本工具**不提供永久删除**：请求走账户的删除设置，` +
        "多数账户是移入回收站，可以再恢复；IMAP 账户若被设为「立即删除」则由账户设置决定，桥不干预。" +
        "回包里的 requested/deleted 都是**请求数**，不是实际删除数：Thunderbird 可能对部分邮件静默跳过。",
      inputSchema: deleteMessageSchema,
    },
    async ({ ids }) => {
      try {
        const args = buildDeleteArgs(ids);
        await rpc.request("messages.delete", args, BULK_WRITE_TIMEOUT_MS);
        // `deleted` 同 `moved`：是请求数。TB 没有批量回执，逐封核实要再查 header。
        return okResult({
          ok: true,
          requested: args.messageIds.length,
          deleted: args.messageIds.length,
          deletion: "account_default",
          note: "已按账户的删除设置处理（通常是移入回收站）；桥没有请求永久删除。",
        });
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );
}
