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
  id: z.string().describe("邮件 id（来自 search_messages 的 messages[].id）"),
  max_body_chars: z
    .number()
    .int()
    .min(500)
    .max(200_000)
    .optional()
    .describe("正文最多返回多少字符，默认 20000；超出会截断并置 body_truncated=true"),
};
