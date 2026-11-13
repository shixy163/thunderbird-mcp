/**
 * 最小 ZIP 写入器。
 *
 * 为什么自己写：本机没有 `zip` 命令，`Compress-Archive` 拒绝 `.xpi` 扩展名，
 * 而 xpi 就是一个根目录带 `manifest.json` 的普通 zip。
 * 只实现「写入」需要的最小子集：deflate/store + 中央目录 + EOCD，不支持 ZIP64（xpi 远小于 4GB）。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export type ZipEntry = { name: string; data: Buffer };

export type ZipOptions = {
  /**
   * 固定时间戳，默认 1980-01-01（ZIP 能表示的最早时间）。
   * 固定它可以让相同输入产出逐字节相同的 xpi，便于用 sha256 对比产物。
   */
  date?: Date;
  /** deflate 级别，默认 9。 */
  level?: number;
};

const CRC_TABLE: number[] = buildCrcTable();

function buildCrcTable(): number[] {
  const table: number[] = new Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS 时间/日期（zip 头里的 2 个 u16 字段）。 */
export function dosDateTime(d: Date): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

export function buildZip(entries: ZipEntry[], opts: ZipOptions = {}): Buffer {
  const stamp = dosDateTime(opts.date ?? new Date(1980, 0, 1, 0, 0, 0));
  const level = opts.level ?? 9;

  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const deflated = zlib.deflateRawSync(entry.data, { level });
    // 压不动的条目直接 store：zip 允许，且对 <200B 的小文件是更优选择。
    const store = deflated.length >= entry.data.length;
    const body = store ? entry.data : deflated;
    const method = store ? 0 : 8;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // bit 11：文件名为 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra 长度

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(stamp.time, 12);
    centralHeader.writeUInt16LE(stamp.date, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    // 30 extra / 32 comment / 34 disk start / 36 internal attrs / 38 external attrs 全为 0
    centralHeader.writeUInt32LE(offset, 42);

    chunks.push(local, name, body);
    central.push(centralHeader, name);
    offset += local.length + name.length + body.length;
  }

  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // 本盘号
  eocd.writeUInt16LE(0, 6); // 中央目录起始盘
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // 注释长度

  return Buffer.concat([...chunks, ...central, eocd]);
}

/** 递归收集目录下的普通文件（跳过点开头的文件/目录），返回 zip 内部的 POSIX 相对路径。 */
export function collectFiles(root: string, prefix = ""): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  for (const dirent of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    if (dirent.name.startsWith(".")) continue;
    const rel = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
    if (dirent.isDirectory()) out.push(...collectFiles(root, rel));
    else if (dirent.isFile()) out.push({ name: rel, path: path.join(root, rel) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
