// 旅日記の文章表示用 Markdown サブセットのパーサー（所有者の決定、2026-12-23）。
// 外部ライブラリは使わず、必要な記法だけを扱う純粋関数。描画は App.tsx 側で
// React のテキストノードとして行うため、HTML は解釈されない。
//
// 対応記法:
//   ブロック: 見出し（## / ###）、段落（空行区切り・段落内の改行は保持）、
//             箇条書き（- または *）、番号付きリスト（1. 形式）、引用（>）、区切り線（---）
//   インライン: **太字**、*斜体*、`コード`、[テキスト](URL)（http/https のみリンク化）
// 記法のないプレーン文章は、そのまま段落として表示される。

export type MdInline =
  | { type: "text"; text: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: MdInline[] }
  | { type: "break" };

export type MdBlock =
  | { type: "heading"; level: 2 | 3; children: MdInline[] }
  | { type: "paragraph"; children: MdInline[] }
  | { type: "list"; ordered: boolean; items: MdInline[][] }
  | { type: "quote"; children: MdInline[] }
  | { type: "hr" };

const HEADING_RE = /^(#{2,3})\s+(.+)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^>\s?(.*)$/;
const UL_RE = /^[-*]\s+(.+)$/;
const OL_RE = /^\d+[.)]\s+(.+)$/;
const LINK_RE = /^\[([^\]]+)\]\(([^)\s]+)\)/;

function isBlockStart(line: string): boolean {
  return HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || UL_RE.test(line) || OL_RE.test(line);
}

/** インライン記法を解析する。閉じていない記法はただの文字列として残す。 */
export function parseInline(src: string): MdInline[] {
  const out: MdInline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push({ type: "text", text: buf });
      buf = "";
    }
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    // コード: 中身はそのまま
    if (rest.startsWith("`")) {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "code", text: src.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    // 太字
    if (rest.startsWith("**")) {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: "strong", children: parseInline(src.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    // 斜体（太字の残り ** はここでは扱わない）
    if (rest.startsWith("*") && !rest.startsWith("**")) {
      const end = src.indexOf("*", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ type: "em", children: parseInline(src.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    // リンク: http/https のみ。それ以外は記法ごと文字列として残す
    if (rest.startsWith("[")) {
      const m = LINK_RE.exec(rest);
      if (m) {
        const [, label, href] = m;
        if (label && href && /^https?:\/\//.test(href)) {
          flush();
          out.push({ type: "link", href, children: parseInline(label) });
        } else {
          buf += m[0];
        }
        i += m[0].length;
        continue;
      }
    }
    buf += src[i];
    i += 1;
  }
  flush();
  return out;
}

/** 複数行を改行ノードでつないでインライン解析する（段落・引用用）。 */
function parseLines(lines: string[]): MdInline[] {
  const out: MdInline[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0) out.push({ type: "break" });
    out.push(...parseInline(line));
  });
  return out;
}

/** Markdown サブセットをブロック配列（AST）に解析する。 */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = (heading[1]?.length === 3 ? 3 : 2) as 2 | 3;
      blocks.push({ type: "heading", level, children: parseInline((heading[2] ?? "").trim()) });
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i] ?? "");
        if (!m) break;
        quoteLines.push(m[1] ?? "");
        i += 1;
      }
      blocks.push({ type: "quote", children: parseLines(quoteLines) });
      continue;
    }
    const isUl = UL_RE.test(line);
    const isOl = !isUl && OL_RE.test(line);
    if (isUl || isOl) {
      const re = isUl ? UL_RE : OL_RE;
      const items: MdInline[][] = [];
      while (i < lines.length) {
        const m = re.exec(lines[i] ?? "");
        if (!m) break;
        items.push(parseInline((m[1] ?? "").trim()));
        i += 1;
      }
      blocks.push({ type: "list", ordered: isOl, items });
      continue;
    }
    // 段落: 空行か次のブロックの開始まで
    const paraLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (!l.trim() || (paraLines.length > 0 && isBlockStart(l))) break;
      paraLines.push(l);
      i += 1;
    }
    blocks.push({ type: "paragraph", children: parseLines(paraLines) });
  }
  return blocks;
}
