/**
 * HTML → 纯文本（纯函数，无 IO、无状态）。
 *
 * 用途：邮件正文大多是 HTML；模型读 HTML 既费 token 又容易被标签/样式干扰，
 * 所以 `get_message` 统一把 text/html 正文转成纯文本再返回。
 *
 * 只做**保内容**的转换，不做摘要/重排/自然语言处理：
 * - 删除 head/script/style/注释（这些是元信息，不是正文）
 * - <br> → 换行；块级元素结束 → 空行；表格单元格 → 空格（避免相邻单元格粘连成一个词）
 * - <pre> 内的空白**原样保留**（先抽出来占位，其余部分转换完再回填）：代码块/对齐文本一旦被压成
 *   单空格就失真了，而“压缩空白”对其他元素是对的
 * - 解 HTML 实体（命名 + 十进制 + 十六进制；未知实体原样保留，不猜）
 * - 每行清行尾空白、压缩连续空格，3 个以上换行压成 1 个空行
 *
 * 已知限制（不处理、不加猜测）：
 * - `&nbsp;` 在非 <pre> 区域被当作普通空格压掉（邮件里常见用 nbsp 做缩进，会丢失缩进层级）
 * - 不做 charset 检测；入参必须是已由 TB 解码好的字符串
 *
 * 刻意不做：Markdown 化、列表加项目符号、链接改写、字符集猜测。
 * 任何"看起来更漂亮"的处理都会改变邮件原意，属于业务判断，不属于这一层。
 */

/** 常见命名实体。只收邮件里高频出现且不会引起歧义的；其余原样保留。 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  plusmn: "±",
  times: "×",
  divide: "÷",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
};

/** 块级元素结束 → 一个空行。 */
const BLOCK_CLOSE =
  /<\s*\/\s*(?:p|div|tr|li|ul|ol|dl|dt|dd|h[1-6]|blockquote|table|thead|tbody|tfoot|section|article|header|footer|figure|figcaption|pre|address|form|fieldset)\s*>/gi;

/** 单元格结束 → 一个空格（否则 <td>订单号</td><td>SO-1</td> 会粘成 "订单号SO-1"）。 */
const CELL_CLOSE = /<\s*\/\s*(?:td|th)\s*>/gi;

/** `<pre>…</pre>`：内容里的空白有语义，抽出来单独处理。 */
const PRE_BLOCK = /<\s*pre\b[^>]*>([\s\S]*?)<\s*\/\s*pre\s*>/gi;
/** 占位符外壳：NUL 在邮件正文里基本不可能出现，且不会被行压缩/trim 改写。 */
const PRE_SLOT = /\u0000pre:(\d+)\u0000/g;

export function htmlToText(html: string): string {
  if (!html) return "";

  // 先把 <pre> 整块换成占位符：后面的压缩空格/行 trim 会毁掉缩进
  const preBlocks: string[] = [];
  const withSlots = String(html).replace(PRE_BLOCK, (_m, inner: string) => {
    preBlocks.push(preToText(inner));
    return `\n\n\u0000pre:${preBlocks.length - 1}\u0000\n\n`;
  });

  const withoutBlocks = withSlots
    // 注释与 head：整块丢弃
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\s*head\b[^>]*>[\s\S]*?<\s*\/\s*head\s*>/gi, "")
    // 脚本/样式内容不是正文
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    // 换行语义
    .replace(/<\s*br\b[^>]*>/gi, "\n")
    .replace(CELL_CLOSE, " ")
    .replace(BLOCK_CLOSE, "\n\n")
    // 其余标签一律去掉（保留标签内文字）
    .replace(/<[^>]*>/g, "");

  const decoded = decodeEntities(withoutBlocks);

  const text = decoded
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (preBlocks.length === 0) return text;
  return text.replace(PRE_SLOT, (_m, i: string) => preBlocks[Number(i)] ?? "");
}

/**
 * `<pre>` 内容：只删标签、解实体、统一换行，**保留**所有空格与缩进；仅清首尾空白（含首尾空行）。
 * 不做行内 trim、不做连续空格压缩——那就是 <pre> 存在的理由。
 */
function preToText(inner: string): string {
  const stripped = String(inner).replace(/<[^>]*>/g, "");
  return decodeEntities(stripped)
    .replace(/\r\n|\r/g, "\n")
    .replace(/^\s+/, "") // 只消首部空白（含开头空行），内部缩进一律保留
    .replace(/\s+$/, ""); // 与上面同理：尾部空白不是内容
}

/**
 * 解实体。未知命名实体保持原样（`&foo;` 可能就是邮件正文里要展示的字符串），
 * 越界的数字实体也不猜，保持原样，避免抛错把整封邮件读失败。
 */
function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}
