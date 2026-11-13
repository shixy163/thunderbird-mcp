import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { htmlToText } from "../util/text.ts";
import { asMessageId, getMessageSchema, listFoldersSchema, searchMessagesSchema, type MessageId } from "./schemas.ts";

/**
 * 读能力工具层：`list_folders` / `search_messages` / `get_message`。
 *
 * 这一层只做两件事：
 *   1) 参数映射与校验（工具入参 → 扩展 op 的 args）
 *   2) 结果归一化（扩展 DTO → 契约字段，HTML 正文转纯文本）
 * 不做排序、不做摘要、不做自然语言处理——那些属于调用方（模型）的决定。
 *
 * 所有失败一律转成 `{ok:false, code, message, retryable}`，code 落在 9 个错误码内，
 * 让模型能据 code/retryable 决定重试还是换策略。
 */

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
/**
 * 单次搜索最多追加几页（防止扩展异常时死循环；每页条数受 messagesPerPage 约束）。
 * 30 页 × 每页上限 100 = 3000 条，足够覆盖 offset 的硬上界（2000）；
 * 想再深就得先缩小结果集，而不是让一次调用在 TB 后台刷几百页。
 */
export const MAX_CONTINUE_CALLS = 30;
export const DEFAULT_MAX_BODY_CHARS = 20_000;
/** 读单封邮件要过磁盘/网络/解密，10s 默认超时不够。 */
const GET_MESSAGE_TIMEOUT_MS = 30_000;
/** abortList 只是清理：不能因为扩展卡住就把一次成功的搜索拖 10 秒。 */
const ABORT_LIST_TIMEOUT_MS = 3_000;

export type SearchInput = {
  folder?: string;
  author?: string;
  subject?: string;
  body?: string;
  full_text?: string;
  from_date?: string;
  to_date?: string;
  unread?: boolean;
  has_attachment?: boolean;
  tags?: string[];
  limit?: number;
  offset?: number;
};

export type MessageSummary = {
  /** 类型由 Thunderbird 决定（真机 TB 159 为 number）；不转字符串，保证可原样回传。 */
  id?: MessageId;
  subject?: string;
  author?: string;
  date?: string;
  read?: boolean;
  flagged?: boolean;
  tags: string[];
  size?: number;
  folder_path?: string;
};

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

/**
 * 工具入参 → `messages.query` 的 args。
 *
 * 刻意**不**设置 `returnMessageListId`：TB 的实现里该选项会把返回值从
 * MessageList 改成裸的 messageListId 字符串（见 ExtensionMessages.sys.mjs 的 startSearch），
 * 那样就连首屏消息都拿不到。分页靠首屏返回的 `MessageList.id`（listId）继续。
 */
export function buildSearchArgs(input: SearchInput) {
  const limit = clamp(input.limit ?? DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const offset = Math.max(Math.trunc(input.offset ?? 0), 0);

  const queryInfo: Record<string, unknown> = {};
  if (input.author) queryInfo.author = input.author;
  if (input.subject) queryInfo.subject = input.subject;
  if (input.body) queryInfo.body = input.body;
  if (input.full_text) queryInfo.fullText = input.full_text;
  if (input.from_date) queryInfo.fromDate = assertIsoDate("from_date", input.from_date);
  if (input.to_date) queryInfo.toDate = assertIsoDate("to_date", input.to_date);
  // false 与 undefined 语义不同：false 是「只要已读/只要无附件」，必须透传
  if (input.unread !== undefined) queryInfo.unread = input.unread;
  if (input.has_attachment !== undefined) queryInfo.attachment = input.has_attachment;
  queryInfo.messagesPerPage = limit;

  return { folderPath: input.folder, queryInfo, limit, offset };
}

/** 扩展返回的 MessageHeader → 契约摘要字段。缺失字段保持 undefined，不编造。 */
export function shapeSearchResult(messages: unknown[]) {
  return { messages: (messages ?? []).map(toSummary) };
}

function toSummary(raw: unknown): MessageSummary {
  const m = (raw ?? {}) as Record<string, any>;
  return {
    id: m.id,
    subject: m.subject,
    author: m.author,
    date: toIsoOrRaw(m.date),
    read: m.read,
    flagged: m.flagged,
    tags: Array.isArray(m.tags) ? m.tags.slice() : [],
    size: m.size,
    folder_path: m.folder && typeof m.folder.path === "string" ? m.folder.path : undefined,
  };
}

/**
 * 完整邮件 → 契约字段。HTML 正文转纯文本，超长截断并如实标记。
 * `body_chars` 是**原始**长度，模型据此判断要不要用更大的 max_body_chars 重读。
 */
export function shapeFullMessage(msg: unknown, maxChars: number = DEFAULT_MAX_BODY_CHARS) {
  const m = (msg ?? {}) as Record<string, any>;
  const raw = typeof m.body === "string" ? m.body : "";
  const contentType = typeof m.contentType === "string" ? m.contentType : "";
  // 判定必须用**原串**：`text/html; charset=utf-8` 也是 HTML，剥参数只用于对外展示
  const text = isHtmlType(contentType) ? htmlToText(raw) : raw;
  const truncated = text.length > maxChars;
  return {
    id: m.id,
    subject: m.subject,
    author: m.author,
    recipients: asStringArray(m.recipients),
    cc: asStringArray(m.ccList),
    date: toIsoOrRaw(m.date),
    body_text: truncated ? safeSlice(text, maxChars) : text,
    body_chars: text.length,
    body_truncated: truncated,
    content_type: mainType(contentType),
    attachments: (Array.isArray(m.attachments) ? m.attachments : []).map((a: any) => ({
      name: a?.name,
      size: a?.size,
      content_type: mainType(a?.contentType),
      part_name: a?.partName,
    })),
    decryption_status: m.decryptionStatus,
    headers_only: Boolean(m.headersOnly),
    size: m.size,
    folder_path: m.folder && typeof m.folder.path === "string" ? m.folder.path : undefined,
  };
}

export type SearchResult = ReturnType<typeof shapeSearchResult> & {
  ok: true;
  total_estimate: number;
  total_exact: boolean;
  has_more: boolean;
  pagination: "exact" | "lower_bound" | "single_page";
};

/**
 * 执行搜索。
 *
 * 分页策略（取舍写在报告里）：
 * - 首屏用 `messagesPerPage=limit`，拿 MessageList（含 listId 与 messages）；
 * - 若 `offset+limit` 超过首屏且 listId 还在，用 `messages.continueList` 续取，最多 MAX_CONTINUE_CALLS 次；
 * - 需要多少页按 `ceil((offset+limit)/limit)` 动态算：连「1 页首屏 + MAX_CONTINUE_CALLS 页续取」都覆盖不到的
 *   offset，在任何 RPC 之前就 BAD_REQUEST。绝不返回「messages: [] + has_more: true」这种自相矛盾的回包——
 *   那会让模型以为「还有更多」而永远拿不到；
 * - 循环里翻了上限仍不够（扩展一直回同一个 listId 之类）→ 同样 BAD_REQUEST，而不是给半截数据；
 * - `listId === null` 表示 TB 侧列表已取尽 → total 精确；
 * - 扩展只回数组（拿不到 listId）→ 明确降级成单页，`total_exact=false`、`pagination="single_page"`，
 *   不假装自己有分页能力；
 * - 无论成功还是抛错，`finally` 都会把手上还活着的 listId abort 掉（见 abortSearchList）。
 */
export async function invokeSearch(
  rpc: Pick<RpcClient, "request">,
  input: SearchInput,
): Promise<SearchResult> {
  const { folderPath, queryInfo, limit, offset } = buildSearchArgs(input);
  const need = offset + limit;
  assertOffsetReachable(limit, need);

  let folderId: string | undefined;
  if (folderPath) {
    const folder = await rpc.request<any>("folders.resolve", { path: folderPath });
    folderId = typeof folder?.id === "string" && folder.id ? folder.id : undefined;
    if (!folderId) throw new BridgeError("FOLDER_NOT_FOUND", `文件夹未解析出 id: ${folderPath}`);
  }
  if (input.tags?.length) queryInfo.tags = await resolveTags(rpc, input.tags);

  const first = readPage(
    await rpc.request<unknown>("messages.query", {
      queryInfo: folderId ? { ...queryInfo, folderId } : queryInfo,
      limit,
    }),
  );

  let collected = first.messages;
  let listId = first.listId;
  const paged = first.paged;
  let exhausted = !paged || listId === null;

  try {
    for (let i = 0; paged && listId && collected.length < need && i < MAX_CONTINUE_CALLS; i++) {
      const next = readPage(await rpc.request<unknown>("messages.continueList", { listId }));
      if (next.messages.length === 0) {
        // 空页就是结束信号，不要再问
        exhausted = true;
        listId = null;
        break;
      }
      collected = collected.concat(next.messages);
      listId = next.listId;
      if (!listId) exhausted = true;
    }

    if (paged && !exhausted && collected.length < need) {
      // 翻页预算用尽但目标窗口还没到手：宁可报错也不给「空列表/半截数据 + has_more」
      throw new BridgeError(
        "BAD_REQUEST",
        `offset=${offset} 超出可翻页范围：本次仅取到 ${collected.length} 条（offset=${offset}, limit=${limit}），` +
          `翻页预算（1 页首屏 + ${MAX_CONTINUE_CALLS} 页续取）已用尽；` +
          `可达上限约为 ${maxReachable(limit)} 条（=(1+${MAX_CONTINUE_CALLS})×${limit}）。` +
          "请减小 offset、增大 limit，或先用更严格的过滤条件缩小结果集",
      );
    }

    return {
      ok: true,
      ...shapeSearchResult(collected.slice(offset, offset + limit)),
      total_estimate: collected.length,
      total_exact: paged && exhausted,
      has_more: paged && !exhausted,
      pagination: !paged ? "single_page" : exhausted ? "exact" : "lower_bound",
    };
  } finally {
    // 抛错路径也要清理：TB 侧的 list 不会因为宿主放弃而停下来
    await abortSearchList(rpc, listId);
  }
}

/** 一次搜索能覆盖的条数上界：首屏 1 页 + 最多 MAX_CONTINUE_CALLS 页续取。 */
function maxReachable(limit: number): number {
  return (1 + MAX_CONTINUE_CALLS) * limit;
}

/**
 * 早期拒绝：每页最多 limit 条，所以 `ceil(need/limit)` 页才够；
 * 超过 1 + MAX_CONTINUE_CALLS 页就是物理上不可达（TB 不会一页给超过 messagesPerPage 条），
 * 直接 BAD_REQUEST，不浪费几十次空 RPC。
 * 这是 schema 里 `offset.max` 之外的第二道闸：直接调 invokeSearch（非 MCP 路径）也受同样约束。
 */
function assertOffsetReachable(limit: number, need: number): void {
  const pagesNeeded = Math.ceil(need / limit);
  if (pagesNeeded > 1 + MAX_CONTINUE_CALLS) {
    throw new BridgeError(
      "BAD_REQUEST",
      `offset 超出可翻页范围（上限 ${maxReachable(limit)} 条）：limit=${limit} 时需要 ${pagesNeeded} 页，` +
        `单次搜索最多翻 ${1 + MAX_CONTINUE_CALLS} 页。请缩小 offset，或先用更严格的过滤条件缩小结果集`,
    );
  }
}

/**
 * 尽力而为地掐掉 TB 侧的搜索结果列表。
 *
 * 为什么必须有：TB 的 `startSearch` 会在**后台继续扫完整个匹配集**往 pages 里塞
 * （ExtensionMessages.sys.mjs 的实现注释自述），我们读一页就走时那个 list 会留在扩展上下文的
 * `Map` 里继续吃内存，而扩展是 persistent 单例 → **跨会话累积**。
 *
 * `listId` 为 null 说明 TB 已经把 list 从 contextLists 里删了（取尽），无需再调；
 * 调用失败（id 已失效 / TB 没有该 API / 通道断了）只当“清理没做成”，不能影响本次搜索的结果。
 */
async function abortSearchList(
  rpc: Pick<RpcClient, "request">,
  listId: string | null,
): Promise<void> {
  if (!listId) return;
  try {
    await rpc.request("messages.abortList", { listId }, ABORT_LIST_TIMEOUT_MS);
  } catch {
    // 静默：清理失败不影响主返回。不写日志——listId 之外的诊断信息为 0，写多了徒增噪声。
  }
}

/** 读单封邮件：正文已转纯文本，附件只给元信息（内容留给附件工具）。 */
export async function invokeGetMessage(
  rpc: Pick<RpcClient, "request">,
  input: { id: MessageId; max_body_chars?: number },
) {
  // 只校验、不转换：id 的类型由 TB 决定（真机实测为 number），String() 化会走 TB 没验证过的路径
  const id = asMessageId(input?.id);
  if (id === null) throw new BridgeError("BAD_REQUEST", "缺少邮件 id");
  const msg = await rpc.request<unknown>(
    "messages.getFull",
    { messageId: id },
    GET_MESSAGE_TIMEOUT_MS,
  );
  return { ok: true as const, ...shapeFullMessage(msg, input.max_body_chars ?? DEFAULT_MAX_BODY_CHARS) };
}

export function toErrorResult(e: unknown): ToolResult {
  const err =
    e instanceof BridgeError ? e : new BridgeError("INTERNAL", e instanceof Error ? e.message : String(e));
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, code: err.code, message: err.message, retryable: err.retryable }),
      },
    ],
    isError: true,
  };
}

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/** 只在本文件内复用：把扩展的 PageDto 归一化，并挡住「返回了 messageListId 字符串」这种契约破坏。 */
function readPage(raw: unknown): { messages: any[]; listId: string | null; paged: boolean } {
  if (Array.isArray(raw)) {
    // 兼容形态：扩展只回了一页数组，没有 listId → 无法继续分页
    return { messages: raw, listId: null, paged: false };
  }
  if (typeof raw === "string") {
    throw new BridgeError(
      "INTERNAL",
      "messages.query 返回了 messageListId 字符串而不是消息页（不应请求 returnMessageListId）",
    );
  }
  if (raw === null || typeof raw !== "object") {
    throw new BridgeError("INTERNAL", `messages.query 返回了非预期数据: ${typeof raw}`);
  }
  const obj = raw as Record<string, any>;
  return {
    messages: Array.isArray(obj.messages) ? obj.messages : [],
    listId: typeof obj.listId === "string" && obj.listId ? obj.listId : null,
    paged: true,
  };
}

/**
 * 标签名/key → TB 的 TagsDetail 过滤体。
 *
 * TB 只认 tag key，且**未知 key 会静默返回空列表**（ExtensionMessages.sys.mjs 里
 * requiredTags 为空时直接 startList([])），所以必须先在本地把未知标签挡住并报 UNKNOWN_TAG，
 * 否则模型会得到「0 封邮件」这种看似正常的错误答案。
 *
 * 返回值形状就是 TB 的 `queryInfo.tags`：`{ tags: { <tagKey>: true }, mode }`
 * （schema `TagsDetail`：`tags` 是 tagKey→bool，`mode` 是 "all" | "any"）。
 * 这里固定 `mode: "all"` = **交集 / AND**：传多个标签就是「同时具备全部标签」，不是 OR。
 * 不给模型留 mode 开关：两种语义混在一个参数里必然被用错，先只提供一种并写进 schema 描述。
 */
async function resolveTags(
  rpc: Pick<RpcClient, "request">,
  tags: string[],
): Promise<{ tags: Record<string, boolean>; mode: "all" }> {
  const available = (await rpc.request<any[]>("messages.tags.list", {})) ?? [];
  const byName = new Map<string, string>();
  const readable: string[] = [];
  for (const t of available) {
    const key = typeof t?.key === "string" ? t.key : "";
    if (!key) continue;
    byName.set(key.toLowerCase(), key);
    if (typeof t.tag === "string" && t.tag) byName.set(t.tag.toLowerCase(), key);
    readable.push(t.tag ? `${key}(${t.tag})` : key);
  }

  const filter: Record<string, boolean> = {};
  const unknown: string[] = [];
  for (const raw of tags) {
    const key = byName.get(String(raw).trim().toLowerCase());
    if (!key) unknown.push(String(raw));
    else filter[key] = true;
  }
  if (unknown.length) {
    const suffix = readable.length
      ? `；可用标签: ${readable.join(", ")}`
      : "；Thunderbird 当前没有配置任何标签";
    throw new BridgeError("UNKNOWN_TAG", `未知标签: ${unknown.join(", ")}${suffix}`);
  }
  return { tags: filter, mode: "all" };
}

function assertIsoDate(field: string, value: string): string {
  // 与 TB SchemaUtils 的 format: "date" 保持一致，避免脏字符串一路穿到 TB 才报错
  const ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{3})?(Z|[-+]\d{2}:?\d{2}))?$/;
  if (!ISO.test(value) || Number.isNaN(Date.parse(value))) {
    throw new BridgeError("BAD_REQUEST", `${field} 不是合法 ISO 8601 日期: ${value}`);
  }
  return value;
}

function isHtmlType(contentType: string): boolean {
  return /^text\/html\b/i.test(contentType);
}

/**
 * `text/html; charset=utf-8` → `text/html`。
 *
 * 只用于**对外展示**（content_type / attachments[].content_type）：带参数的串对模型没用还多费 token，
 * 两种形态混着返回也不利于比较。HTML 的判定仍走 `isHtmlType(原串)`，不要用剥完的值。
 */
function mainType(contentType: unknown): string | undefined {
  if (typeof contentType !== "string") return undefined;
  const main = contentType.split(";")[0].trim().toLowerCase();
  return main || undefined;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function toIsoOrRaw(v: unknown): string | undefined {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString();
  return typeof v === "string" ? v : undefined;
}

function safeSlice(s: string, n: number): string {
  const cut = s.slice(0, n);
  // 别把代理对切成半个字符
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function clamp(n: number, lo: number, hi: number): number {
  const v = Math.trunc(Number.isFinite(n) ? n : lo);
  return Math.min(Math.max(v, lo), hi);
}

export function registerReadTools(mcp: McpServer, rpc: RpcClient): void {
  mcp.registerTool(
    "list_folders",
    {
      title: "列出邮箱账户与文件夹",
      description: "返回 Thunderbird 中所有账户及其文件夹树（含未读数与总数）。",
      inputSchema: listFoldersSchema,
    },
    async ({ account }) => {
      try {
        const data = await rpc.request("accounts.list", { includeSubFolders: true, account });
        return okResult({ ok: true, accounts: data });
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "search_messages",
    {
      title: "搜索邮件",
      description:
        "按发件人/主题/正文/时间/文件夹/未读/附件/标签检索邮件，返回摘要列表（不含正文与附件清单）。" +
        "total_exact=true 表示 total_estimate 是精确条数；has_more=true 表示后面还有结果，可用 offset 翻页。",
      inputSchema: searchMessagesSchema,
    },
    async (args) => {
      try {
        return okResult(await invokeSearch(rpc, args));
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );

  mcp.registerTool(
    "get_message",
    {
      title: "读取单封邮件",
      description:
        "取回单封邮件的完整正文（HTML 自动转纯文本）与附件清单（只含元信息，不含内容）。" +
        "body_truncated=true 时可调大 max_body_chars 重读。",
      inputSchema: getMessageSchema,
    },
    async (args) => {
      try {
        return okResult(await invokeGetMessage(rpc, args));
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );
}
