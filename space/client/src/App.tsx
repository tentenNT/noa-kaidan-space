// 「ノワの怪談集」初版: 一覧（検索・タグ／怖さ絞り込み・今夜の一話）と
// 本文リーダー。作者は複数Muse対応（初版はノワ）、編集者てんこ、
// 読者（viewのみ）。作者名はサーバーがレジストリから決める。
// お気に入り・既読・コメントは実装しない（SPEC.md）。
//
// 一覧は画面復帰時（フォーカス／表示復帰）に再取得し、手動更新ボタンも
// 置く。常時ポーリングはしない。本文は Markdown サブセットを React の
// テキストノードとして描画するため、生HTMLは解釈されない。

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { parseMarkdown, type MdInline } from "./markdown";

const FIELDS = actionFields<typeof Actions>();

type StoryMeta = ApiResponse<typeof api, "liststories">["stories"][number];

const FEAR_LABEL = ["", "ほんのり", "ぞわり", "ひやり", "震える", "眠れない"];

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function readingMinutes(charCount: number): number {
  return Math.max(1, Math.round(charCount / 600));
}

function FearMarks({ level }: { level: number }) {
  return (
    <span aria-label={`怖さレベル${level}（${FEAR_LABEL[level] ?? ""}）`} className="whitespace-nowrap">
      <span style={{ color: "var(--accent)" }}>{"●".repeat(level)}</span>
      <span style={{ color: "var(--border)" }}>{"●".repeat(5 - level)}</span>
      <span className="ml-1 text-xs" style={{ color: "var(--dim)" }}>
        {FEAR_LABEL[level] ?? ""}
      </span>
    </span>
  );
}

function renderInline(nodes: MdInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.type) {
      case "text":
        return <span key={key}>{node.text}</span>;
      case "break":
        return <br key={key} />;
      case "strong":
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case "code":
        return (
          <code key={key} className="rounded px-1" style={{ background: "var(--surface-alt)" }}>
            {node.text}
          </code>
        );
      case "link":
        return (
          <a key={key} href={node.href} target="_blank" rel="noreferrer" className="underline">
            {renderInline(node.children, key)}
          </a>
        );
    }
  });
}

function MarkdownBody({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className="font-mincho text-base leading-8">
      {blocks.map((block, i) => {
        const key = `b-${i}`;
        switch (block.type) {
          case "heading":
            return block.level === 2 ? (
              <h2 key={key} className="mt-6 mb-2 text-xl font-bold">
                {renderInline(block.children, key)}
              </h2>
            ) : (
              <h3 key={key} className="mt-5 mb-2 text-lg font-bold">
                {renderInline(block.children, key)}
              </h3>
            );
          case "paragraph":
            return (
              <p key={key} className="my-3">
                {renderInline(block.children, key)}
              </p>
            );
          case "list": {
            const items = block.items.map((item, j) => (
              <li key={`${key}-${j}`}>{renderInline(item, `${key}-${j}`)}</li>
            ));
            return block.ordered ? (
              <ol key={key} className="my-3 list-decimal pl-6">
                {items}
              </ol>
            ) : (
              <ul key={key} className="my-3 list-disc pl-6">
                {items}
              </ul>
            );
          }
          case "quote":
            return (
              <blockquote
                key={key}
                className="my-3 border-l-4 pl-4 italic"
                style={{ borderColor: "var(--moon)", color: "var(--dim)" }}
              >
                {renderInline(block.children, key)}
              </blockquote>
            );
          case "hr":
            return <hr key={key} className="my-6" style={{ borderColor: "var(--border)" }} />;
        }
      })}
    </div>
  );
}

function StoryCard({ story, onOpen }: { story: StoryMeta; onOpen: (id: number) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(story.id)}
      className="w-full rounded-2xl border p-4 text-left"
      style={{ background: "var(--surface)", borderColor: "var(--border)" }}
    >
      <div className="flex items-start justify-between gap-3">
        <h2 className="font-mincho text-lg font-bold break-words">{story.title}</h2>
        <FearMarks level={story.fearLevel} />
      </div>
      {story.summary && (
        <p className="mt-1 text-sm break-words" style={{ color: "var(--dim)" }}>
          {story.summary}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs" style={{ color: "var(--dim)" }}>
        <span>作者：{story.author}</span>
        <span>約{readingMinutes(story.charCount)}分</span>
        <span>{formatDate(story.createdAt)}登録</span>
        {story.tags.map((tag) => (
          <span
            key={tag}
            className="rounded-full px-2 py-0.5"
            style={{ background: "var(--surface-alt)" }}
          >
            {tag}
          </span>
        ))}
      </div>
    </button>
  );
}

function Reader({ id, onBack }: { id: number; onBack: () => void }) {
  const query = useQuery({
    queryKey: ["story", id],
    queryFn: () => api.getstory({ id }),
  });
  const story = query.data?.story ?? null;

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      <button
        type="button"
        onClick={onBack}
        className="mt-4 rounded-full border px-4 text-sm"
        style={{ borderColor: "var(--border)", background: "var(--surface)" }}
      >
        ← 一覧へ戻る
      </button>
      {query.isPending && <p className="mt-8 text-sm">読み込んでいます…</p>}
      {query.isError && (
        <p className="mt-8 text-sm" style={{ color: "var(--accent)" }}>
          読み込めませんでした。更新してもう一度試してください。
        </p>
      )}
      {query.isSuccess && !story && (
        <p className="mt-8 text-sm">この話は見つかりませんでした。</p>
      )}
      {story && (
        <article className="mt-6">
          <h1 className="font-mincho text-2xl font-bold break-words">{story.title}</h1>
          <div
            className="mt-2 flex flex-wrap items-center gap-2 text-sm"
            style={{ color: "var(--dim)" }}
          >
            <span>作者：{story.author}</span>
            <FearMarks level={story.fearLevel} />
            <span>約{readingMinutes(story.charCount)}分</span>
            {story.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full px-2 py-0.5 text-xs"
                style={{ background: "var(--surface-alt)" }}
              >
                {tag}
              </span>
            ))}
          </div>
          <hr className="my-5" style={{ borderColor: "var(--border)" }} />
          <MarkdownBody text={story.body} />
          {story.editorNote && (
            <aside
              className="mt-8 rounded-2xl border p-4"
              style={{ background: "var(--surface)", borderColor: "var(--border)" }}
            >
              <h2 className="text-sm font-bold" style={{ color: "var(--moon)" }}>
                編集者より
              </h2>
              <p className="mt-1 text-sm leading-6 whitespace-pre-wrap break-words">
                {story.editorNote}
              </p>
              <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
                編集者：てんこ
              </p>
            </aside>
          )}
          <button
            type="button"
            onClick={onBack}
            className="mt-10 w-full rounded-full border px-4 text-sm"
            style={{ borderColor: "var(--border)", background: "var(--surface)" }}
          >
            ← 一覧へ戻る
          </button>
        </article>
      )}
    </main>
  );
}

export function App() {
  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [fearLevel, setFearLevel] = useState<number | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);

  const list = useQuery({
    queryKey: ["stories", search, tag, fearLevel],
    queryFn: () => api.liststories({ query: search, tag, fearLevel }),
  });

  // 画面復帰時に一覧を取り直す。常時ポーリングはしない。
  useEffect(() => {
    const refetch = () => {
      if (document.visibilityState === "visible") void list.refetch();
    };
    window.addEventListener("focus", refetch);
    document.addEventListener("visibilitychange", refetch);
    return () => {
      window.removeEventListener("focus", refetch);
      document.removeEventListener("visibilitychange", refetch);
    };
    // list.refetch は安定した参照として扱う
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, tag, fearLevel]);

  const stories = list.data?.stories ?? [];
  const filterTags = list.data?.filterTags ?? [];
  const total = list.data?.total ?? 0;

  const openRandom = () => {
    if (stories.length === 0) return;
    const picked = stories[Math.floor(Math.random() * stories.length)];
    if (picked) setOpenId(picked.id);
  };

  return (
    <div className="min-h-screen" style={{ background: "var(--bg)", color: "var(--text)" }}>
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {openId != null ? (
        <Reader id={openId} onBack={() => setOpenId(null)} />
      ) : (
        <main className="mx-auto w-full max-w-2xl px-4 pb-10">
          <header className="pt-8 pb-4 text-center">
            <p className="text-2xl" aria-hidden="true" style={{ color: "var(--moon)" }}>
              ☾
            </p>
            <h1 className="font-mincho mt-1 text-3xl font-bold">ノワの怪談集</h1>
            <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
              作者：ノワほか　／　編集者：てんこ
            </p>
            <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
              読者のために、夜の話を集めました。全{total}話。
            </p>
          </header>

          <div className="flex gap-2">
            <input
              {...FIELDS.liststories.query}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="題名・本文・タグで検索"
              aria-label="怪談を検索"
              className="min-w-0 flex-1 rounded-full border px-4 text-sm"
              style={{
                background: "var(--surface)",
                borderColor: "var(--border)",
                color: "var(--text)",
              }}
            />
            <button
              type="button"
              onClick={() => void list.refetch()}
              className="shrink-0 rounded-full border px-4 text-sm"
              style={{ borderColor: "var(--border)", background: "var(--surface)" }}
            >
              更新
            </button>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={openRandom}
              disabled={stories.length === 0}
              className="rounded-full px-4 text-sm font-bold disabled:opacity-40"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              今夜の一話
            </button>
            {[null, 1, 2, 3, 4, 5].map((level) => (
              <button
                key={level ?? "all"}
                type="button"
                onClick={() => setFearLevel(level)}
                aria-pressed={fearLevel === level}
                className="rounded-full border px-3 text-sm"
                style={{
                  borderColor: "var(--border)",
                  background: fearLevel === level ? "var(--surface-alt)" : "var(--surface)",
                  fontWeight: fearLevel === level ? 700 : 400,
                }}
              >
                {level == null ? "怖さ全部" : `怖さ${level}`}
              </button>
            ))}
          </div>

          {(filterTags.length > 0 || tag !== "") && (
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setTag("")}
                aria-pressed={tag === ""}
                className="rounded-full border px-3 text-sm"
                style={{
                  borderColor: "var(--border)",
                  background: tag === "" ? "var(--surface-alt)" : "var(--surface)",
                  fontWeight: tag === "" ? 700 : 400,
                }}
              >
                タグ全部
              </button>
              {filterTags.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTag(tag === t ? "" : t)}
                  aria-pressed={tag === t}
                  className="rounded-full border px-3 text-sm"
                  style={{
                    borderColor: "var(--border)",
                    background: tag === t ? "var(--surface-alt)" : "var(--surface)",
                    fontWeight: tag === t ? 700 : 400,
                  }}
                >
                  {t}
                </button>
              ))}
            </div>
          )}

          <section className="mt-5 flex flex-col gap-3">
            {list.isPending && <p className="text-sm">読み込んでいます…</p>}
            {list.isError && (
              <p className="text-sm" style={{ color: "var(--accent)" }}>
                読み込めませんでした。更新ボタンを試してください。
              </p>
            )}
            {list.isSuccess && stories.length === 0 && (
              <p className="rounded-2xl border p-6 text-center text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--dim)" }}>
                {total === 0
                  ? "まだ話がありません。最初の原稿を待っています。"
                  : "条件に合う話がありません。検索や絞り込みを変えてみてください。"}
              </p>
            )}
            {stories.map((story) => (
              <StoryCard key={story.id} story={story} onOpen={setOpenId} />
            ))}
          </section>

          <footer className="mt-10 text-center text-xs" style={{ color: "var(--dim)" }}>
            <p>作者：ノワほか　／　編集者：てんこ</p>
          </footer>
        </main>
      )}
    </div>
  );
}
