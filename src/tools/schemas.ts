import { z } from "zod";

/**
 * 工具的入参 schema。放在单独文件里，避免 read.ts 被 zod 细节淹没，
 * 也让 Task 7/8 的写工具能复用同一套描述风格。
 *
 * 原则：描述写给模型看（什么时候用、边界在哪），校验交给 zod。
 * 这里不做业务判断（不排序、不摘要、不猜用户意图）。
 */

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
    .describe("标签名或标签 key，多个标签取交集；未知标签会直接报错并列出可用标签"),
  limit: z.number().int().min(1).max(100).optional().describe("本页最多返回多少条，默认 20，上限 100"),
  offset: z.number().int().min(0).optional().describe("跳过前多少条（分页用），默认 0"),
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
