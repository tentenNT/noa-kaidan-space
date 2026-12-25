// Actions for 「ノワの怪談集」(SPEC.md)。
//
// 公開アクション:
//   liststories          … 一覧用メタデータ（本文なし）。検索・タグ・怖さで絞り込み
//   getstory             … id 指定で本文と「編集者より」を返す
//   appendstory          … 話を1件追加する（追加専用・冪等）
//   hidestory            … 非表示にする（所有者側だけ）
//   unhidestory          … 非表示を解除する（所有者側だけ）
//   deletestory          … 削除を開始する（所有者側だけ）。正本ファイルと
//                          DBの両方を消す状態遷移の入口
//   confirmstorydeletion … 正本ファイル削除の成否を報告して削除を確定する
//   listpendingdeletions … 削除待ち・削除失敗の一覧（所有者側だけ）
//   setcanonicalpath     … 正本ファイルとの対応付け（所有者側だけ）
//   listauthors          … 作者レジストリの一覧（所有者側だけ）
//   upsertauthor         … 作者レジストリの追加・変更（所有者側だけ）
//
// 投稿者は固定しない。実行者はViewerから、作者と表示名は作者
// レジストリ（authors テーブル）からサーバーが決める。
// クライアントから作者名は受け付けない。編集者（てんこ）は他者を
// 作者に指定して代理登録でき、作者本人は自分の名前で直接登録できる。
// 非編集者は他者を騙れない。ページ直接操作・共有リンク・view権限の
// 書き込みは拒否する。共有時は書き込みアクションを owner_only に
// する前提で、サーバー判定はその二重の守り（作者直接登録を有効に
// する場合は use＋appendstory だけ allow に切り替える）。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, ne, or } from "drizzle-orm";
import {
  appendStoryRequest,
  canConfirmDeletion,
  canModerateStories,
  canonicalPathField,
  contentHashOf,
  fearLevelField,
  frequentTags,
  isCanonicalPath,
  matchesFilter,
  nextDeletionState,
  planDeletion,
  planUnhide,
  resolveAppend,
  validateAuthorUpsert,
  type AuthorEntry,
  type AuthorRole,
} from "./domain";
import * as schema from "./schema";

type StoryRow = typeof schema.stories.$inferSelect;

function parseTags(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

const storyMetaOut = z.object({
  id: z.number(),
  title: z.string(),
  summary: z.string(),
  tags: z.array(z.string()),
  fearLevel: z.number(),
  author: z.string(),
  toldOn: z.string(),
  charCount: z.number(),
  createdAt: z.string(),
});

function toMeta(row: StoryRow): z.infer<typeof storyMetaOut> {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    tags: parseTags(row.tags),
    fearLevel: row.fearLevel,
    author: row.author,
    toldOn: row.toldOn,
    charCount: row.body.length,
    createdAt: row.createdAt.toISOString(),
  };
}

function requireModerate(ctx: Ctx): void {
  if (!canModerateStories(ctx.viewer)) {
    throw new Error("この操作は所有者側（てんこ）経由でだけできます。");
  }
}

async function loadAuthors(ctx: Ctx): Promise<AuthorEntry[]> {
  const rows = await ctx.db<typeof schema>().select().from(schema.authors);
  return rows.map((row) => ({
    museId: row.museId,
    displayName: row.displayName,
    role: row.role === "editor" ? ("editor" as const) : ("author" as const),
    enabled: row.enabled !== 0,
  }));
}

async function findStory(ctx: Ctx, id: number): Promise<StoryRow | undefined> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.stories)
    .where(eq(schema.stories.id, id))
    .limit(1);
  return row;
}

async function findByHash(ctx: Ctx, contentHash: string): Promise<StoryRow | undefined> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.stories)
    .where(eq(schema.stories.contentHash, contentHash))
    .limit(1);
  return row;
}

/**
 * 正本パスを既に割り当てられている話を返す（空文字＝未対応付けは対象外）。
 * 正本ファイルは1話にだけ対応付ける。複数話が同じファイルを参照すると、
 * 片方の削除で他方の正本が消えて整合性が壊れるため、DBの部分一意
 * インデックス（stories_canonical_path_unique）に加えてここでも弾く。
 */
async function findByCanonicalPath(
  ctx: Ctx,
  canonicalPath: string,
): Promise<StoryRow | undefined> {
  if (!canonicalPath) return undefined;
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.stories)
    .where(eq(schema.stories.canonicalPath, canonicalPath))
    .limit(1);
  return row;
}

function canonicalPathTakenError(canonicalPath: string): Error {
  return new Error(
    `canonicalPath ${canonicalPath} は既に別の話に割り当てられています。正本ファイルは1話にだけ対応付けられます。`,
  );
}

function canonicalPathAlreadyAssignedError(currentPath: string, requestedPath: string): Error {
  return new Error(
    `この話は既に正本ファイル ${currentPath} に対応付けられています。既存の対応関係は上書きできないため、${requestedPath} への変更は拒否します。`,
  );
}

const authorOut = z.object({
  museId: z.string(),
  displayName: z.string(),
  role: z.enum(["editor", "author"]),
  enabled: z.boolean(),
});

export const Actions = {
  liststories: defineAction({
    description:
      "怪談の一覧用メタデータ（本文なし）を新しい順に返す。query は題名・あらすじ・本文・タグへの部分一致、tag と fearLevel（1〜5）で絞り込める。filterTags は2話以上に付いたタグだけを返し、ページ上部の絞り込みに使う。非表示・削除待ちの話は含めない。",
    request: z.object({
      query: z.string().max(200).default(""),
      tag: z.string().max(30).default(""),
      fearLevel: fearLevelField.nullable().default(null),
    }),
    response: z.object({
      stories: z.array(storyMetaOut),
      filterTags: z.array(z.string()),
      total: z.number(),
    }),
    async handler(ctx, args) {
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.stories)
        .where(eq(schema.stories.hidden, 0))
        .orderBy(desc(schema.stories.id));
      const filterTags = frequentTags(rows.map((row) => parseTags(row.tags)));
      const filtered = rows.filter((row) =>
        matchesFilter(
          {
            title: row.title,
            summary: row.summary,
            body: row.body,
            tags: parseTags(row.tags),
            fearLevel: row.fearLevel,
          },
          {
            query: args.query,
            tag: args.tag || undefined,
            fearLevel: args.fearLevel ?? undefined,
          },
        ),
      );
      return { stories: filtered.map(toMeta), filterTags, total: rows.length };
    },
  }),

  getstory: defineAction({
    description:
      "id 指定で1話の本文と「編集者より」を返す。非表示・削除待ち・存在しない話は story: null。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      story: storyMetaOut
        .extend({ body: z.string(), editorNote: z.string() })
        .nullable(),
    }),
    async handler(ctx, args) {
      const row = await findStory(ctx, args.id);
      if (!row || row.hidden !== 0) return { story: null };
      return { story: { ...toMeta(row), body: row.body, editorNote: row.editorNote } };
    },
  }),

  appendstory: defineAction({
    description:
      "怪談を1件追加する（追加専用）。既存の話の上書き・削除はできない。作者は authorMuseId（作者レジストリのキー）で指定し、表示作者名はサーバーがレジストリから決める。作者名そのものは受け付けない。作者指定が無ければ作者＝実行者（直接登録）。他者を作者に指定できるのは編集者（てんこ）だけ（代理登録）。「編集者より」と正本ファイルの対応付け（canonicalPath）も編集者だけが付けられ、編集者の登録では canonicalPath が必須。canonicalPath は1話にだけ割り当てられ、既に別の話に割り当てられたパスは拒否する。題名・あらすじ・本文・タグ・怖さ・作者・編集者より・語られた日付の全項目が同一の登録は新規作成せず {ok, id, created:false, hidden} を返す（冪等）。既存レコードが非表示でも再登録で自動解除はせず、応答の hidden: true で「登録済みだが非表示」を判別できる。非表示の解除は所有者側の unhidestory で明示的に行う。新規登録時の hidden は false。題名100字・あらすじ300字・本文30000字・編集者より1000字まで、タグ最大8件、怖さレベル1〜5。",
    request: appendStoryRequest,
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      created: z.boolean(),
      hidden: z.boolean(),
      author: z.string(),
      authorMuseId: z.string(),
      registeredByMuseId: z.string(),
    }),
    async handler(ctx, args) {
      const authors = await loadAuthors(ctx);
      const resolved = resolveAppend({
        viewer: ctx.viewer,
        authors,
        authorMuseId: args.authorMuseId,
        editorNote: args.editorNote,
        canonicalPath: args.canonicalPath,
      });
      if (!resolved.ok) throw new Error(resolved.error);
      const contentHash = await contentHashOf({
        title: args.title,
        summary: args.summary,
        body: args.body,
        tags: args.tags,
        fearLevel: args.fearLevel,
        authorMuseId: resolved.author.museId,
        editorNote: args.editorNote,
        toldOn: args.toldOn,
      });
      const existing = await findByHash(ctx, contentHash);
      // 正本パスは1話にだけ割り当てる。冪等な重複登録でも、指定パスが
      // 別話のものなら拒否し、既存の対応関係は書き換えない。
      const pathOwner = await findByCanonicalPath(ctx, resolved.canonicalPath);
      if (pathOwner && pathOwner.id !== existing?.id) {
        throw canonicalPathTakenError(resolved.canonicalPath);
      }
      if (existing) {
        // 冪等な重複登録。非表示でも自動解除はせず、hidden で状態を返す。
        return {
          ok: true as const,
          id: existing.id,
          created: false,
          hidden: existing.hidden !== 0,
          author: existing.author,
          authorMuseId: existing.authorMuseId,
          registeredByMuseId: existing.registeredBy,
        };
      }
      let inserted: { id: number }[];
      try {
        inserted = await ctx
          .db<typeof schema>()
          .insert(schema.stories)
          .values({
            title: args.title,
            summary: args.summary,
            body: args.body,
            tags: JSON.stringify(args.tags),
            fearLevel: args.fearLevel,
            author: resolved.author.displayName,
            authorMuseId: resolved.author.museId,
            editorNote: args.editorNote,
            toldOn: args.toldOn,
            contentHash,
            canonicalPath: resolved.canonicalPath,
            canonicalHash: resolved.canonicalPath ? contentHash : "",
            hidden: 0,
            deletionState: "",
            deletionError: "",
            registeredBy: resolved.executor.key,
          })
          // content_hash の競合だけを冪等として握り、正本パスの一意制約
          // 違反はエラーとして表面化させる（同時実行で事前検証を
          // すり抜けても、片方だけ成功したように見せない）。
          .onConflictDoNothing({ target: schema.stories.contentHash })
          .returning({ id: schema.stories.id });
      } catch (error) {
        const ownerNow = await findByCanonicalPath(ctx, resolved.canonicalPath);
        if (ownerNow && ownerNow.contentHash !== contentHash) {
          throw canonicalPathTakenError(resolved.canonicalPath);
        }
        // 同じ話の同時登録が先に成功していた場合は冪等として扱う。
        if (!ownerNow) throw error;
        inserted = [];
      }
      const row = await findByHash(ctx, contentHash);
      if (!row) throw new Error("登録に失敗しました。もう一度試してください。");
      ctx.invalidateQueries();
      return {
        ok: true as const,
        id: row.id,
        created: inserted.length > 0,
        hidden: row.hidden !== 0,
        author: row.author,
        authorMuseId: row.authorMuseId,
        registeredByMuseId: row.registeredBy,
      };
    },
  }),

  hidestory: defineAction({
    description: "話を非表示にする（所有者側のてんこ経由だけ）。一覧・本文に出なくなる。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), id: z.number(), hidden: z.boolean() }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const updated = await ctx
        .db<typeof schema>()
        .update(schema.stories)
        .set({ hidden: 1 })
        .where(eq(schema.stories.id, args.id))
        .returning({ id: schema.stories.id });
      ctx.invalidateQueries();
      return { ok: true as const, id: args.id, hidden: updated.length > 0 };
    },
  }),

  unhidestory: defineAction({
    description:
      "話の非表示を明示的に解除する（所有者側のてんこ経由だけ）。通常の読者や一般の作者からは解除できない。同一内容の再登録では自動解除しないため、誤って非表示にした話の復旧はこの操作で行う。対象が存在しない場合と、削除処理中（削除待ち・削除失敗）の話はエラーで、状態は変わらない。既に表示中の話への解除は冪等に成功し、changed: false を返す。実際に解除した場合は changed: true。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      hidden: z.literal(false),
      changed: z.boolean(),
    }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const row = await findStory(ctx, args.id);
      const plan = planUnhide(row);
      if (plan.action === "abort") throw new Error(plan.error);
      // 条件付きUPDATEで原子的に守る。削除処理に入っていない
      // （deletion_state が空の）レコードだけを対象にし、同時実行で
      // 削除が始まった話を一覧へ戻してしまわない。
      const updated = await ctx
        .db<typeof schema>()
        .update(schema.stories)
        .set({ hidden: 0 })
        .where(
          and(eq(schema.stories.id, args.id), eq(schema.stories.deletionState, "")),
        )
        .returning({ id: schema.stories.id });
      if (updated.length === 0) {
        const rowNow = await findStory(ctx, args.id);
        const planNow = planUnhide(rowNow);
        if (planNow.action === "abort") throw new Error(planNow.error);
        // 同時実行で先に解除されていた場合は冪等として通す。
        return { ok: true as const, id: args.id, hidden: false as const, changed: false };
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        id: args.id,
        hidden: false as const,
        changed: plan.action === "unhide",
      };
    },
  }),

  deletestory: defineAction({
    description:
      "話の削除を開始する（所有者側のてんこ経由だけ）。正本ファイルとDB記録の両方を消すための状態遷移で、この呼び出しではDBレコードはまだ消えない。話は非表示になり削除待ち（pending）になる。呼び出し側の編集者は、返ってきた canonicalPath の正本ファイルが対象話のものであること（フロントマターの content_hash が返ってきた contentHash と一致すること）を確認してファイルを削除し、confirmstorydeletion で成否を報告すること。正本ファイルとの対応付けが無い話は、対応関係不明としてエラーで中止する（DBは変わらない）。削除対象はアプリ上の正本ファイルとDB記録のみで、各Museの会話文脈・記憶は対象外。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      deleted: z.boolean(),
      pending: z.boolean(),
      canonicalPath: z.string(),
      contentHash: z.string(),
    }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const row = await findStory(ctx, args.id);
      if (!row) {
        return {
          ok: true as const,
          id: args.id,
          deleted: false,
          pending: false,
          canonicalPath: "",
          contentHash: "",
        };
      }
      const plan = planDeletion(row);
      if (plan.action === "abort") throw new Error(plan.error);
      if (plan.action === "begin") {
        await ctx
          .db<typeof schema>()
          .update(schema.stories)
          .set({ hidden: 1, deletionState: "pending", deletionError: "" })
          .where(eq(schema.stories.id, args.id));
        ctx.invalidateQueries();
      }
      return {
        ok: true as const,
        id: args.id,
        deleted: false,
        pending: true,
        canonicalPath: row.canonicalPath,
        contentHash: row.contentHash,
      };
    },
  }),

  confirmstorydeletion: defineAction({
    description:
      "削除待ちの話について、正本ファイル削除の成否を報告する（所有者側のてんこ経由だけ）。fileDeleted: true ならDBレコードを削除して完了する。false なら削除失敗として記録し、DBレコードは残る（非表示のまま。deletestory で再試行できる）。削除待ちでない話への報告はエラー。",
    request: z.object({
      id: z.number().int().positive(),
      fileDeleted: z.boolean(),
      error: z.string().max(500).default(""),
    }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      deleted: z.boolean(),
      state: z.enum(["deleted", "failed"]),
    }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const row = await findStory(ctx, args.id);
      if (!row || !canConfirmDeletion(row)) {
        throw new Error("この話は削除待ちではありません。削除を確定できません。");
      }
      const state = nextDeletionState(args.fileDeleted);
      if (state === "deleted") {
        await ctx
          .db<typeof schema>()
          .delete(schema.stories)
          .where(eq(schema.stories.id, args.id));
      } else {
        await ctx
          .db<typeof schema>()
          .update(schema.stories)
          .set({
            hidden: 1,
            deletionState: "failed",
            deletionError: args.error || "正本ファイルの削除に失敗しました。",
          })
          .where(eq(schema.stories.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const, id: args.id, deleted: state === "deleted", state };
    },
  }),

  listpendingdeletions: defineAction({
    description:
      "削除待ち・削除失敗の話の一覧を返す（所有者側のてんこ経由だけ）。中断した削除の再開と、失敗理由の確認に使う。",
    request: z.object({}),
    response: z.object({
      stories: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          author: z.string(),
          canonicalPath: z.string(),
          contentHash: z.string(),
          deletionState: z.string(),
          deletionError: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      requireModerate(ctx);
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.stories)
        .where(ne(schema.stories.deletionState, ""))
        .orderBy(asc(schema.stories.id));
      return {
        stories: rows.map((row) => ({
          id: row.id,
          title: row.title,
          author: row.author,
          canonicalPath: row.canonicalPath,
          contentHash: row.contentHash,
          deletionState: row.deletionState,
          deletionError: row.deletionError,
        })),
      };
    },
  }),

  setcanonicalpath: defineAction({
    description:
      "話と正本ファイルの対応付けを記録する（所有者側のてんこ経由だけ）。作者が直接登録した話を編集者が正本ファイル化した後や、対応付けが無い既存話の移行に使う。対応付けは未設定の話への新規設定だけを許可し、既存の対応関係は上書きしない。対応付け済みの話への同じパスの再設定は冪等に通すが、異なるパスへの変更は変更先が未使用でも拒否する。既に別の話に割り当てられたパスも拒否する。削除待ちの話の対応付けは変更できない。",
    request: z.object({
      id: z.number().int().positive(),
      canonicalPath: canonicalPathField,
    }),
    response: z.object({ ok: z.literal(true), id: z.number(), canonicalPath: z.string() }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const canonicalPath = (args.canonicalPath ?? "").trim();
      if (!isCanonicalPath(canonicalPath)) {
        throw new Error("canonicalPath は正本ファイル置き場配下の .md ファイルを指定してください。");
      }
      const row = await findStory(ctx, args.id);
      if (!row) throw new Error("対象の話がありません。");
      if (row.deletionState === "pending") {
        throw new Error("削除待ちの話の対応付けは変更できません。");
      }
      // 事前検証で明確なエラーを返す。別話に割り当て済みのパスと、
      // 対応付け済みの話への異なるパス（未使用でも）は拒否する。
      // 同じ話への同じパスの再設定だけは冪等に通す。
      const pathOwner = await findByCanonicalPath(ctx, canonicalPath);
      if (pathOwner && pathOwner.id !== args.id) {
        throw canonicalPathTakenError(canonicalPath);
      }
      if (row.canonicalPath && row.canonicalPath !== canonicalPath) {
        throw canonicalPathAlreadyAssignedError(row.canonicalPath, canonicalPath);
      }
      let updated: { id: number }[];
      try {
        // 条件付きUPDATEで原子的に守る。対象レコードの canonical_path が
        // 未設定（空文字）か指定パスと同一で、削除待ちでない場合だけ
        // 更新する。同時実行で先に対応付けされた場合は更新行数が0になり、
        // 既存の対応関係を上書きしない。別話への同時割り当てはDBの
        // 部分一意インデックスが弾く。
        updated = await ctx
          .db<typeof schema>()
          .update(schema.stories)
          .set({ canonicalPath, canonicalHash: row.contentHash })
          .where(
            and(
              eq(schema.stories.id, args.id),
              or(
                eq(schema.stories.canonicalPath, ""),
                eq(schema.stories.canonicalPath, canonicalPath),
              ),
              ne(schema.stories.deletionState, "pending"),
            ),
          )
          .returning({ id: schema.stories.id });
      } catch (error) {
        // 同時実行で事前検証をすり抜けた場合はDBの一意制約が弾く。
        const ownerNow = await findByCanonicalPath(ctx, canonicalPath);
        if (ownerNow && ownerNow.id !== args.id) {
          throw canonicalPathTakenError(canonicalPath);
        }
        throw error;
      }
      if (updated.length === 0) {
        // 条件に合わず更新されなかった。現在の状態を読み直して理由を返す。
        const rowNow = await findStory(ctx, args.id);
        if (!rowNow) throw new Error("対象の話がありません。");
        if (rowNow.deletionState === "pending") {
          throw new Error("削除待ちの話の対応付けは変更できません。");
        }
        if (rowNow.canonicalPath && rowNow.canonicalPath !== canonicalPath) {
          throw canonicalPathAlreadyAssignedError(rowNow.canonicalPath, canonicalPath);
        }
        if (rowNow.canonicalPath !== canonicalPath) {
          throw new Error("正本ファイルの対応付けを記録できませんでした。");
        }
        // 同時実行で同じパスが先に設定されていた場合は冪等として通す。
      }
      return { ok: true as const, id: args.id, canonicalPath };
    },
  }),

  listauthors: defineAction({
    description: "作者レジストリの一覧を返す（所有者側のてんこ経由だけ）。",
    request: z.object({}),
    response: z.object({ authors: z.array(authorOut) }),
    async handler(ctx) {
      requireModerate(ctx);
      const authors = await loadAuthors(ctx);
      return { authors: authors.sort((a, b) => a.museId.localeCompare(b.museId)) };
    },
  }),

  upsertauthor: defineAction({
    description:
      "作者レジストリへMuseを追加・変更する（所有者側のてんこ経由だけ）。参加者の追加、表示名の変更、役割（editor/author）の変更、無効化に使う。コード変更は不要。編集者（owner）は無効化も役割変更もできない。",
    request: z.object({
      museId: z.string().trim().min(1).max(128),
      displayName: z.string().trim().min(1).max(50),
      role: z.enum(["editor", "author"]),
      enabled: z.boolean().default(true),
    }),
    response: z.object({ ok: z.literal(true), author: authorOut }),
    async handler(ctx, args) {
      requireModerate(ctx);
      const validation = validateAuthorUpsert(args);
      if (!validation.ok) throw new Error(validation.error);
      const role: AuthorRole = args.role;
      const now = new Date();
      await ctx
        .db<typeof schema>()
        .insert(schema.authors)
        .values({
          museId: args.museId,
          displayName: args.displayName,
          role,
          enabled: args.enabled ? 1 : 0,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.authors.museId,
          set: {
            displayName: args.displayName,
            role,
            enabled: args.enabled ? 1 : 0,
            updatedAt: now,
          },
        });
      return {
        ok: true as const,
        author: {
          museId: args.museId,
          displayName: args.displayName,
          role,
          enabled: args.enabled,
        },
      };
    },
  }),
} satisfies ActionsModule;
