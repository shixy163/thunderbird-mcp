import { z } from "zod";

/**
 * 工具的入参 schema。放在单独文件里，避免 read.ts 被 zod 细节淹没，
 * 也让 Task 7/8 的写工具能复用同一套描述风格。
 *
 * 原则：描述写给模型看（什么时候用、边界在哪），校验交给 zod。
 * 这里不做业务判断（不排序、不摘要、不猜用户意图）。
 */

/**
 * offset 的硬上界。与 `read.ts` 的可翻页范围同口径：
 * 1 页首屏 + 30 页续取 × 每页最多 100 条 = 3100 条，2000 留有余量且能让模型一眼看懂「不能翻太远」。
 * 放在这里而不是 read.ts，是因为 schema 在模块求值时就要用到它（反向 import 会造成循环依赖）。
 */
export const MAX_OFFSET = 2000;

/** 写操作单次最多处理多少封：超过就必须拆成多次调用，避免一次请求挂着几十秒。 */
export const MAX_IDS = 100;

/**
 * 邮件 id 的真实类型：**由 Thunderbird 决定**，不由本桥决定。
 *
 * 真机取证（TB 159）：`search_messages` 回的 `messages[].id` 是 **number**（如 `1`），
 * 而 schema 曾只声明 string → `get_message {id: 1}` 被 MCP SDK 以 -32602 拒掉，
 * 表现为「能搜到却读不出」。所以所有 id 入参都声明成双类型。
 *
 * **不做类型转换**：把 number 转成 string 再发给 TB 是没验证过的路径（很可能得到
 * 「Message not found」），转换等于用一个新故障换掉旧故障。拿到的 id 原样回传即可用。
 */
export const messageIdSchema = z.union([z.string(), z.number()]);

export type MessageId = z.infer<typeof messageIdSchema>;

/**
 * 校验并**原样**返回一个邮件 id；非法（空串/空白/非有限数字/其它类型）返回 null。
 *
 * 只做「能用不能用」的判定，不做 string ↔ number 转换——理由见 `messageIdSchema`。
 * string 会 trim（模型常带空格），number 保持数值不变。
 */
export function asMessageId(raw: unknown): MessageId | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * 写工具入参 schema。
 *
 * 注意：`ids` **刻意不加** `.min(1)/.max(MAX_IDS)`。MCP SDK 在入参不过 zod 时回的是
 * JSON-RPC 协议错误（-32602），模型拿不到 `{ok:false, code}` 就没法判断「是重试还是改参数」；
 * 把数量校验全部收在 `validateIds()` 里，错误形态才能和其他失败一致。schema 只负责类型。
 */
export const writeIdsSchema = {
  ids: z
    .array(messageIdSchema)
    .describe(`邮件 id 列表（来自 search_messages 或 get_message），1-${MAX_IDS} 条；空数组或超上限会回 BAD_REQUEST`),
};

export const createDraftSchema = {
  to: z.array(z.string()).optional().describe('收件人列表，如 ["张三 <a@b.c>"]；可以留空（只存草稿，不发送）'),
  cc: z.array(z.string()).optional().describe("抄送列表"),
  bcc: z.array(z.string()).optional().describe("密送列表"),
  subject: z.string().describe("主题；可以是空串，但字段必须有"),
  body_text: z.string().describe("纯文本正文（未提供 body_html 时就是正文）"),
  body_html: z
    .string()
    .optional()
    .describe("HTML 正文；提供时默认按 HTML 存，除非显式 is_plain_text=true"),
  is_plain_text: z
    .boolean()
    .optional()
    .describe("是否按纯文本存。省略时：给了 body_html 就按 HTML，否则按纯文本；" + "显式 false 必须同时给 body_html"),
};

export const moveMessageSchema = {
  ids: writeIdsSchema.ids,
  to_folder: z.string().describe("目标文件夹（路径或 id，如 /Archives、归档）；同名文件夹会要求加账号名"),
};

export const markReadSchema = {
  ids: writeIdsSchema.ids,
  read: z.boolean().describe("true 标记为已读，false 标记为未读"),
};

export const setTagsSchema = {
  ids: writeIdsSchema.ids,
  tags: z
    .array(z.string())
    .describe(
      "标签名或标签 key（来自 messages.tags.list）。**替换**原有标签，不是追加；" +
        "未知标签不会生效，会在返回的 unknown_tags 里原样列出；全部未知时直接报 UNKNOWN_TAG",
    ),
};

export const deleteMessageSchema = {
  ids: writeIdsSchema.ids,
};

export const listFoldersSchema = {
  account: z.string().optional().describe("账户 id 或名称；省略则返回全部账户"),
};

export const searchMessagesSchema = {
  folder: z.string().optional().describe("文件夹路径或 id（如 /INBOX、收件箱）；省略则搜全部账户"),
  author: z.string().optional().describe("发件人邮箱或姓名（邮箱需完整匹配，姓名部分匹配）"),
  subject: z.string().optional().describe("主题包含的关键字"),
  body: z.string().optional().describe("正文包含的关键字"),
  full_text: z.string().optional().describe("主题/正文/发件人任一处包含的关键字（最宽松）"),
  from_date: z
    .string()
    .optional()
    .describe("ISO 8601 日期或时间戳，返回该时刻之后的邮件；只写日期表示当天 00:00"),
  to_date: z
    .string()
    .optional()
    .describe("ISO 8601 日期或时间戳，返回该时刻之前的邮件；只写日期会**整段排除当天**，需要含当天请写 T23:59:59"),
  unread: z.boolean().optional().describe("true 只返回未读，false 只返回已读；省略则不限"),
  has_attachment: z.boolean().optional().describe("true 只返回带附件的邮件，false 只返回无附件的；省略则不限"),
  tags: z
    .array(z.string())
    .optional()
    .describe(
      "标签名或标签 key。**多个标签是 AND（交集，必须同时具备全部标签）**，不是 OR；" +
        "想放宽请拆成多次搜索。未知标签会直接报错并列出可用标签",
    ),
  limit: z.number().int().min(1).max(100).optional().describe("本页最多返回多少条，默认 20，上限 100"),
  offset: z
    .number()
    .int()
    .min(0)
    .max(MAX_OFFSET)
    .optional()
    .describe(
      `跳过前多少条（分页用），默认 0，上限 ${MAX_OFFSET}；` +
        // 这里的 30 与 read.ts 的 MAX_CONTINUE_CALLS 同源；read.ts 反向 import 会成环，故此处写字面量。
        "但真实可达范围还受翻页预算约束：一次搜索最多 1 页首屏 + 30 页续取，即约 (1+30)×limit 条" +
        "（limit=10 时只有约 310 条，limit=1 时只有约 31 条，远小于 2000），`offset` 超过它会被直接拒绝（BAD_REQUEST）；" +
        "需要更靠后的结果时，先用更严格的过滤条件缩小结果集，或增大 limit，而不是一直加大 offset",
    ),
};

export const getMessageSchema = {
  id: messageIdSchema.describe(
    "邮件 id（来自 search_messages 的 messages[].id）。类型由 Thunderbird 决定，" +
      "本机实测是 number，也有字符串形式；请原样回传，不要自己转成字符串或数字",
  ),
  max_body_chars: z
    .number()
    .int()
    .min(500)
    .max(200_000)
    .optional()
    .describe("正文最多返回多少字符，默认 20000；超出会截断并置 body_truncated=true"),
};
