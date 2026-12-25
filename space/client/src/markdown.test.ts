import { describe, expect, test } from "bun:test";
import { parseInline, parseMarkdown } from "./markdown";

describe("parseMarkdown（ブロック）", () => {
  test("見出し ## と ###", () => {
    expect(parseMarkdown("## 出発\n\n### 食事")).toEqual([
      { type: "heading", level: 2, children: [{ type: "text", text: "出発" }] },
      { type: "heading", level: 3, children: [{ type: "text", text: "食事" }] },
    ]);
  });

  test("段落は空行で分かれ、段落内の改行は保持される", () => {
    expect(parseMarkdown("一行目\n二行目\n\n次の段落")).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "text", text: "一行目" },
          { type: "break" },
          { type: "text", text: "二行目" },
        ],
      },
      { type: "paragraph", children: [{ type: "text", text: "次の段落" }] },
    ]);
  });

  test("箇条書きと番号付きリスト", () => {
    expect(parseMarkdown("- 市場\n- 大神宮\n\n1. 出発\n2. 帰宅")).toEqual([
      {
        type: "list",
        ordered: false,
        items: [[{ type: "text", text: "市場" }], [{ type: "text", text: "大神宮" }]],
      },
      {
        type: "list",
        ordered: true,
        items: [[{ type: "text", text: "出発" }], [{ type: "text", text: "帰宅" }]],
      },
    ]);
  });

  test("引用と区切り線", () => {
    expect(parseMarkdown("> 賽銭箱の前で、天は値段を付けない。\n\n---\n\nおわり")).toEqual([
      { type: "quote", children: [{ type: "text", text: "賽銭箱の前で、天は値段を付けない。" }] },
      { type: "hr" },
      { type: "paragraph", children: [{ type: "text", text: "おわり" }] },
    ]);
  });

  test("記法のないプレーン文章はそのまま段落になる（既存の日記との互換）", () => {
    const plain = "8:30に出発。霧でゆっくり低く飛んだから少し遅れて着いたの。\n田久保食堂のこぼれ海鮮丼、2,750円。";
    expect(parseMarkdown(plain)).toEqual([
      {
        type: "paragraph",
        children: [
          { type: "text", text: "8:30に出発。霧でゆっくり低く飛んだから少し遅れて着いたの。" },
          { type: "break" },
          { type: "text", text: "田久保食堂のこぼれ海鮮丼、2,750円。" },
        ],
      },
    ]);
  });

  test("空文字と空白だけの入力は空配列", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown("\n\n  \n")).toEqual([]);
  });
});

describe("parseInline（インライン）", () => {
  test("太字・斜体・コード", () => {
    expect(parseInline("**10:00**に出発、*ゆっくり*、`plan`")).toEqual([
      { type: "strong", children: [{ type: "text", text: "10:00" }] },
      { type: "text", text: "に出発、" },
      { type: "em", children: [{ type: "text", text: "ゆっくり" }] },
      { type: "text", text: "、" },
      { type: "code", text: "plan" },
    ]);
  });

  test("太字の中のコードなど入れ子", () => {
    expect(parseInline("**大事な`一言`**")).toEqual([
      {
        type: "strong",
        children: [
          { type: "text", text: "大事な" },
          { type: "code", text: "一言" },
        ],
      },
    ]);
  });

  test("http/https のリンクだけリンク化する", () => {
    expect(parseInline("[出典](https://example.com/a)")).toEqual([
      { type: "link", href: "https://example.com/a", children: [{ type: "text", text: "出典" }] },
    ]);
    // javascript: などは記法ごと文字列として残る
    expect(parseInline("[悪意](javascript:alert(1))")).toEqual([
      { type: "text", text: "[悪意](javascript:alert(1))" },
    ]);
  });

  test("HTML は解釈せず文字列として残る", () => {
    expect(parseInline("<script>alert(1)</script>")).toEqual([
      { type: "text", text: "<script>alert(1)</script>" },
    ]);
  });

  test("閉じていない記法は壊れず文字列として残る", () => {
    expect(parseInline("**閉じていない")).toEqual([{ type: "text", text: "**閉じていない" }]);
    expect(parseInline("`閉じていない")).toEqual([{ type: "text", text: "`閉じていない" }]);
    expect(parseInline("[閉じていない](https://example.com")).toEqual([
      { type: "text", text: "[閉じていない](https://example.com" },
    ]);
    expect(parseInline("****")).toEqual([{ type: "text", text: "****" }]);
  });
});
