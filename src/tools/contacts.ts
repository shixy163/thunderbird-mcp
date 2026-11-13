import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import type { RpcLike } from "../util/chunk.ts";
import { toErrorResult, type ToolResult } from "./read.ts";

/**
 * `search_addressbook`：通讯录模糊搜索。
 *
 * 适配层（`extension/adapters/contacts.js` 的 `contacts.quickSearch`）已经负责：
 * 对象形态 queryInfo、显式 includeRemote:false（不碰 LDAP/CardDAV）、abCard 扁平属性 → DTO。
 * 本层只做入参夹紧与结果归约——不重新实现适配，也不在这里排序/打分。
 */

export const DEFAULT_CONTACTS_LIMIT = 10;
export const MAX_CONTACTS_LIMIT = 50;

export type ContactsQuery = { query: string; limit: number };

/**
 * 工具入参 → `contacts.quickSearch` 的 args。
 * 空 query 直接拒：TB 的 searchString 为空会退化成「列出全部联系人」，
 * 那不是模型想要的，也会把整本通讯录塞进上下文。
 */
export function buildContactsQuery(input: { query?: string; limit?: number }): ContactsQuery {
  const query = typeof input?.query === "string" ? input.query.trim() : "";
  if (!query) throw new BridgeError("BAD_REQUEST", "query 不能为空（不做全量导出）");
  const raw = input.limit ?? DEFAULT_CONTACTS_LIMIT;
  const n = Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_CONTACTS_LIMIT;
  return { query, limit: Math.min(Math.max(n, 1), MAX_CONTACTS_LIMIT) };
}

export type ContactDto = {
  id?: string;
  display_name: string;
  emails: string[];
  organization?: string;
  phone?: string;
};

/**
 * 扩展 DTO → 契约字段。缺字段不编造（organization/phone 直接省略）。
 * 非数组回包是契约破坏：静默成 0 条会让模型以为「通讯录里没人」，必须报 INTERNAL。
 */
export function shapeContacts(raw: unknown): ContactDto[] {
  if (!Array.isArray(raw)) {
    throw new BridgeError("INTERNAL", `contacts.quickSearch 返回了非数组: ${typeof raw}`);
  }
  return raw.map((item) => {
    const c = (item ?? {}) as Record<string, unknown>;
    const dto: ContactDto = {
      display_name: typeof c.display_name === "string" ? c.display_name : "",
      emails: Array.isArray(c.emails) ? c.emails.filter((e): e is string => typeof e === "string") : [],
    };
    if (typeof c.id === "string" && c.id) dto.id = c.id;
    if (typeof c.organization === "string" && c.organization) dto.organization = c.organization;
    if (typeof c.phone === "string" && c.phone) dto.phone = c.phone;
    return dto;
  });
}

export async function invokeSearchContacts(
  rpc: RpcLike,
  input: { query?: string; limit?: number },
): Promise<{ ok: true; contacts: ContactDto[] }> {
  const { query, limit } = buildContactsQuery(input);
  const raw = await rpc.request("contacts.quickSearch", { query, limit });
  return { ok: true, contacts: shapeContacts(raw) };
}

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function registerContactsTool(mcp: McpServer, rpc: RpcClient): void {
  mcp.registerTool(
    "search_addressbook",
    {
      title: "搜索通讯录",
      description:
        "在 Thunderbird 通讯录（仅本地，不含 LDAP/CardDAV）中按姓名/邮箱模糊搜索联系人，" +
        `返回 id、display_name、emails、organization、phone。默认 ${DEFAULT_CONTACTS_LIMIT} 条，最多 ${MAX_CONTACTS_LIMIT} 条。`,
      inputSchema: {
        query: z.string().min(1).describe("姓名或邮箱片段（区分大小写由 Thunderbird 决定）"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_CONTACTS_LIMIT)
          .optional()
          .describe(`返回条数，默认 ${DEFAULT_CONTACTS_LIMIT}，上限 ${MAX_CONTACTS_LIMIT}`),
      },
    },
    async (args) => {
      try {
        return okResult(await invokeSearchContacts(rpc, args));
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );
}
