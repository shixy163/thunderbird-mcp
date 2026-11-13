import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RpcClient } from "../protocol/rpc.ts";
import { BridgeError } from "../protocol/errors.ts";
import { collectAttachment, MAX_ATTACHMENT_BYTES, type RpcLike } from "../util/chunk.ts";
import { resolveSaveDir } from "../util/paths.ts";
import { toErrorResult, type ToolResult } from "./read.ts";

/**
 * `get_attachment`：把邮件附件落盘。
 *
 * 分工：
 *  - 字节怎么来（分块、完整性、上限）在 `src/util/chunk.ts`；
 *  - 落盘目录怎么定（相对 ~/Downloads/tbmail-mcp、拒绝逃逸）在 `src/util/paths.ts`；
 *  - 本文件只做：文件名清洗、不覆盖策略、错误翻译。
 *
 * 文件名为什么要清洗：`file_name` 来自模型/邮件头，可能是 `..`、`C:\Windows\x.exe`
 * 或带 `\0` 的脏串。目录本身已被 resolveSaveDir 钉在允许根内，但一个含分隔符的**文件名**
 * 足以再跳一层（`path.join(dir, "../x")`），所以分隔符与非法字符必须先变成 `_`。
 */

export const MAX_FILE_NAME_CHARS = 120;

/** Windows 保留设备名：即便带扩展名也无法创建（CON.txt 也一样）。 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** 非法文件名字符（Windows 全禁 + 控制字符）。 */
const ILLEGAL_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/**
 * 把任意字符串变成可安全拼进落盘目录的文件名。
 * 空/`.`/`..` 一律回退成 `attachment.bin`（`..` 不处理会让 `path.join` 跳出目录）。
 */
export function safeFileName(raw: unknown, fallback = "attachment.bin"): string {
  if (typeof raw !== "string") return fallback;
  // 先清洗非法字符（含 / \ : ），再做长度与保留名处理
  let name = raw.replace(ILLEGAL_CHARS, "_").trim();
  // Windows 不允许以点或空格结尾
  name = name.replace(/[. ]+$/, "");
  if (name === "" || name === "." || name === "..") return fallback;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;

  if (name.length > MAX_FILE_NAME_CHARS) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, MAX_FILE_NAME_CHARS - ext.length) + ext;
  }
  return name;
}

function asWriteError(e: unknown, target: string): BridgeError {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new BridgeError("PERMISSION_DENIED", `落盘目录不可写: ${path.dirname(target)}`);
  }
  if (code === "ENOSPC" || code === "EDQUOT") {
    return new BridgeError("INTERNAL", `磁盘空间不足，写入失败: ${target}`);
  }
  return new BridgeError("INTERNAL", `写入失败(${code ?? "unknown"}): ${target}`);
}

/**
 * 独占创建 + 写入：同名文件已存在时追加 `-1`、`-2`…
 *
 * 为什么不直接覆盖：附件是用户的原始数据，同名不同内容时静默覆盖 = 不可逆的数据丢失，
 * 而 MCP 工具没有交互确认的机会。用 `wx` 打开是**原子**的存在性判定，
 * 多个会话并发落同名文件时也不会互相踩。
 */
function writeUnique(dir: string, fileName: string, bytes: Buffer): string {
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, fileName.length - ext.length) : fileName;

  for (let i = 0; i < 1000; i++) {
    const target = path.join(dir, i === 0 ? fileName : `${stem}-${i}${ext}`);
    let fd: number;
    try {
      fd = fs.openSync(target, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw asWriteError(e, target);
    }
    try {
      fs.writeFileSync(fd, bytes);
    } catch (e) {
      // 半截文件不能留：删掉再抛，否则用户拿到一个大小不对、sha256 对不上的文件
      try {
        fs.closeSync(fd);
      } catch {
        /* 已经坏了，忽略 */
      }
      try {
        fs.unlinkSync(target);
      } catch {
        /* 同上 */
      }
      throw asWriteError(e, target);
    }
    fs.closeSync(fd);
    return target;
  }
  throw new BridgeError("INTERNAL", `同名文件过多（>1000），请换一个 file_name: ${fileName}`);
}

export type GetAttachmentArgs = {
  id: string;
  part_name: string;
  save_dir?: string;
  file_name?: string;
};

export type SavedAttachment = {
  ok: true;
  saved_path: string;
  /** 实际落盘的文件名（可能因重名追加了 -1，与入参不同）。 */
  file_name: string;
  size: number;
  sha256: string;
};

/**
 * 取附件 → 校验 → 落盘。
 * 顺序刻意是「先校验目录、再取字节」：目录非法时不该先让 TB 把 50MB 读进内存。
 */
export async function invokeGetAttachment(
  rpc: RpcLike,
  args: GetAttachmentArgs,
  opts: { allowedRoots?: string[] } = {},
): Promise<SavedAttachment> {
  const id = typeof args?.id === "string" ? args.id.trim() : "";
  const partName = typeof args?.part_name === "string" ? args.part_name.trim() : "";
  if (!id) throw new BridgeError("BAD_REQUEST", "缺少邮件 id");
  if (!partName) throw new BridgeError("BAD_REQUEST", "缺少 part_name（来自 get_message 的 attachments[].part_name）");

  const dir = resolveSaveDir(args.save_dir, opts.allowedRoots);
  const { bytes, sha256 } = await collectAttachment(rpc, { messageId: id, partName });
  const fileName = safeFileName(args.file_name ?? defaultName(partName));
  const savedPath = writeUnique(dir, fileName, bytes);
  return {
    ok: true,
    saved_path: savedPath,
    file_name: path.basename(savedPath),
    size: bytes.length,
    sha256,
  };
}

/** 没给 file_name 时退回 partName（如 `1.2`）：文件名难看但不会误导成别的附件。 */
function defaultName(partName: string): string {
  return `attachment-${partName.replace(/[^\w.-]+/g, "-")}.bin`;
}

function okResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

export function registerAttachmentTool(
  mcp: McpServer,
  rpc: RpcClient,
  opts: { allowedRoots?: string[] } = {},
): void {
  mcp.registerTool(
    "get_attachment",
    {
      title: "保存附件到本地",
      description:
        `把指定邮件的附件保存到本地目录（默认 ~/Downloads/tbmail-mcp，可用 save_dir 指定其下的相对子目录），` +
        `返回落盘路径、字节数与 sha256。单附件上限 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)}MB；` +
        `同名文件不会被覆盖（自动追加 -1/-2）。part_name 来自 get_message 的 attachments[]，file_name 建议传 attachments[].name。`,
      inputSchema: {
        id: z.string().min(1).describe("邮件 id"),
        part_name: z.string().min(1).describe("附件 partName，来自 get_message 返回的 attachments[].part_name"),
        save_dir: z
          .string()
          .optional()
          .describe("相对 ~/Downloads/tbmail-mcp 的子目录；不允许绝对路径或 .."),
        file_name: z.string().optional().describe("另存文件名；省略则按 partName 生成"),
      },
    },
    async (args) => {
      try {
        return okResult(await invokeGetAttachment(rpc, args as GetAttachmentArgs, opts));
      } catch (e) {
        return toErrorResult(e);
      }
    },
  );
}
