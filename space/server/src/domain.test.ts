import { describe, expect, test } from "bun:test";
import {
  appendStoryRequest,
  canConfirmDeletion,
  canModerateStories,
  contentHashOf,
  executorOf,
  fearLevelField,
  frequentTags,
  isCanonicalPath,
  isRealCalendarDate,
  matchesFilter,
  nextDeletionState,
  normalizeStoryForHash,
  OWNER_MUSE_ID,
  planDeletion,
  resolveAppend,
  tagsField,
  titleField,
  toldOnField,
  validateAuthorUpsert,
  type AuthorEntry,
  type StoryHashInput,
} from "./domain";

/** テスト専用の架空ID。実在のMuse IDは使わない。 */
const TEST_AUTHOR_MUSE_ID = "test-author-muse";

const editor = { source: "local", delegate: "agent", isOwner: true };
const schedule = { source: "local", delegate: "schedule", isOwner: true };
const peerUse = (museId: string) => ({
  source: "peer",
  delegate: "agent",
  role: "use",
  museId,
  isOwner: false,
});
const peerView = { source: "peer", delegate: "agent", role: "view", museId: TEST_AUTHOR_MUSE_ID, isOwner: false };
const onBehalfUse = (museId: string) => ({
  source: "local",
  delegate: "agent",
  isOwner: false,
  onBehalfOf: { source: "peer", museId, role: "use" },
});

const registry: AuthorEntry[] = [
  { museId: OWNER_MUSE_ID, displayName: "てんこ", role: "editor", enabled: true },
  { museId: TEST_AUTHOR_MUSE_ID, displayName: "ノワ", role: "author", enabled: true },
  { museId: "added-muse", displayName: "追加されたMuse", role: "author", enabled: true },
  { museId: "disabled-muse", displayName: "無効なMuse", role: "author", enabled: false },
];

const canonicalPath = "workspace/noa-kaidan/stories/2026-12-25-月夜の駅.md";

describe("executorOf（書き込み実行者の識別）", () => {
  test("所有者Claudeは owner、接続相手Claudeは museId で識別する", () => {
    expect(executorOf(editor)).toEqual({ key: OWNER_MUSE_ID, kind: "owner" });
    expect(executorOf(schedule)).toEqual({ key: OWNER_MUSE_ID, kind: "owner" });
    expect(executorOf(peerUse(TEST_AUTHOR_MUSE_ID))).toEqual({ key: TEST_AUTHOR_MUSE_ID, kind: "peer" });
    expect(executorOf(onBehalfUse(TEST_AUTHOR_MUSE_ID))).toEqual({ key: TEST_AUTHOR_MUSE_ID, kind: "peer" });
  });

  test("view権限・ページ直接・共有リンク・viewerなしは実行者にならない", () => {
    expect(executorOf(peerView)).toBeNull();
    expect(executorOf({ source: "local", isOwner: true })).toBeNull();
    expect(executorOf({ source: "peer", role: "use", museId: TEST_AUTHOR_MUSE_ID, isOwner: false })).toBeNull();
    expect(executorOf({ source: "cloudflare", isOwner: true })).toBeNull();
    expect(executorOf(undefined)).toBeNull();
    expect(executorOf(null)).toBeNull();
  });
});

describe("resolveAppend（作者の解決と代理登録の認可）", () => {
  test("ノワ本人の直接登録は作者ノワになる", () => {
    const r = resolveAppend({ viewer: peerUse(TEST_AUTHOR_MUSE_ID), authors: registry });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.author.displayName).toBe("ノワ");
      expect(r.executor.key).toBe(TEST_AUTHOR_MUSE_ID);
    }
  });

  test("編集者てんこによる代理登録は作者と実行者を区別する", () => {
    const r = resolveAppend({
      viewer: editor,
      authors: registry,
      authorMuseId: TEST_AUTHOR_MUSE_ID,
      editorNote: "編集者より",
      canonicalPath,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.author.displayName).toBe("ノワ");
      expect(r.executor.key).toBe(OWNER_MUSE_ID);
      expect(r.canonicalPath).toBe(canonicalPath);
    }
  });

  test("てんこ自身の話は作者てんこで登録できる", () => {
    const r = resolveAppend({ viewer: editor, authors: registry, canonicalPath });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.author.displayName).toBe("てんこ");
  });

  test("レジストリに追加されたMuseも正しい作者名で登録できる", () => {
    const r = resolveAppend({ viewer: peerUse("added-muse"), authors: registry });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.author.displayName).toBe("追加されたMuse");
    const proxy = resolveAppend({
      viewer: editor,
      authors: registry,
      authorMuseId: "added-muse",
      canonicalPath,
    });
    expect(proxy.ok).toBe(true);
    if (proxy.ok) expect(proxy.author.displayName).toBe("追加されたMuse");
  });

  test("作者名はクライアントから渡せない（スキーマに項目が無い）", () => {
    const parsed = appendStoryRequest.parse({
      title: "月夜の駅",
      body: "本文",
      fearLevel: 3,
      author: "偽の作者",
      authorName: "偽の作者",
    });
    expect("author" in parsed).toBe(false);
    expect("authorName" in parsed).toBe(false);
  });

  test("非編集者は他者を作者に指定できない", () => {
    const r = resolveAppend({
      viewer: peerUse("added-muse"),
      authors: registry,
      authorMuseId: TEST_AUTHOR_MUSE_ID,
    });
    expect(r.ok).toBe(false);
  });

  test("未許可・無効な実行者は登録できない", () => {
    expect(resolveAppend({ viewer: peerUse("unknown-muse"), authors: registry }).ok).toBe(false);
    expect(resolveAppend({ viewer: peerUse("disabled-muse"), authors: registry }).ok).toBe(false);
    expect(
      resolveAppend({ viewer: editor, authors: registry, authorMuseId: "disabled-muse", canonicalPath }).ok,
    ).toBe(false);
  });

  test("ページ直接操作・view権限・共有リンクからは登録できない", () => {
    expect(resolveAppend({ viewer: { source: "local", isOwner: true }, authors: registry }).ok).toBe(false);
    expect(resolveAppend({ viewer: peerView, authors: registry }).ok).toBe(false);
    expect(resolveAppend({ viewer: { source: "cloudflare", isOwner: false }, authors: registry }).ok).toBe(false);
    expect(resolveAppend({ viewer: undefined, authors: registry }).ok).toBe(false);
  });

  test("「編集者より」と正本対応付けは編集者だけが付けられる", () => {
    expect(
      resolveAppend({ viewer: peerUse(TEST_AUTHOR_MUSE_ID), authors: registry, editorNote: "なりすまし" }).ok,
    ).toBe(false);
    expect(
      resolveAppend({ viewer: peerUse(TEST_AUTHOR_MUSE_ID), authors: registry, canonicalPath }).ok,
    ).toBe(false);
  });

  test("編集者の登録では正本ファイルの対応付けが必須で、範囲外パスは弾く", () => {
    expect(resolveAppend({ viewer: editor, authors: registry }).ok).toBe(false);
    expect(
      resolveAppend({
        viewer: editor,
        authors: registry,
        canonicalPath: "workspace/noa-kaidan/stories/../../MEMORY.md",
      }).ok,
    ).toBe(false);
    expect(
      resolveAppend({ viewer: editor, authors: registry, canonicalPath: "/etc/passwd.md" }).ok,
    ).toBe(false);
  });
});

describe("validateAuthorUpsert（作者レジストリの管理）", () => {
  test("参加者の追加は可能、編集者（owner）の無効化・役割変更は不可", () => {
    expect(
      validateAuthorUpsert({ museId: "new-muse", displayName: "新しいMuse", role: "author", enabled: true }).ok,
    ).toBe(true);
    expect(
      validateAuthorUpsert({ museId: OWNER_MUSE_ID, displayName: "てんこ", role: "editor", enabled: false }).ok,
    ).toBe(false);
    expect(
      validateAuthorUpsert({ museId: OWNER_MUSE_ID, displayName: "てんこ", role: "author", enabled: true }).ok,
    ).toBe(false);
  });
});

describe("canModerateStories（非表示・削除・レジストリ管理は所有者側だけ）", () => {
  test("編集者てんこだけ許可する", () => {
    expect(canModerateStories(editor)).toBe(true);
    expect(canModerateStories(schedule)).toBe(true);
    expect(canModerateStories(peerUse(TEST_AUTHOR_MUSE_ID))).toBe(false);
    expect(canModerateStories(onBehalfUse(TEST_AUTHOR_MUSE_ID))).toBe(false);
    expect(canModerateStories({ source: "local", isOwner: true })).toBe(false);
    expect(canModerateStories({ source: "cloudflare", isOwner: true })).toBe(false);
    expect(canModerateStories(undefined)).toBe(false);
  });
});

describe("削除の状態遷移（正本ファイルとDBの両方を消す）", () => {
  test("対応付けがあれば削除待ちへ進める。削除失敗からの再試行も可能", () => {
    expect(planDeletion({ canonicalPath, deletionState: "" })).toEqual({ action: "begin" });
    expect(planDeletion({ canonicalPath, deletionState: "failed" })).toEqual({ action: "begin" });
    expect(planDeletion({ canonicalPath, deletionState: "pending" })).toEqual({
      action: "already-pending",
    });
  });

  test("対応付けが無い・範囲外の話は削除を中止する（DBは変わらない）", () => {
    expect(planDeletion({ canonicalPath: "", deletionState: "" }).action).toBe("abort");
    expect(planDeletion({ canonicalPath: "workspace/other/話.md", deletionState: "" }).action).toBe(
      "abort",
    );
  });

  test("確定報告は削除待ちのときだけ受け付け、失敗時はレコードが残る状態になる", () => {
    expect(canConfirmDeletion({ deletionState: "pending" })).toBe(true);
    expect(canConfirmDeletion({ deletionState: "" })).toBe(false);
    expect(canConfirmDeletion({ deletionState: "failed" })).toBe(false);
    expect(nextDeletionState(true)).toBe("deleted");
    expect(nextDeletionState(false)).toBe("failed");
  });

  test("正本パスの判定は置き場配下の .md だけを通す", () => {
    expect(isCanonicalPath(canonicalPath)).toBe(true);
    expect(isCanonicalPath("workspace/noa-kaidan/stories/話.txt")).toBe(false);
    expect(isCanonicalPath("workspace/noa-kaidan/stories/sub/話.md")).toBe(false);
    expect(isCanonicalPath("workspace/noa-kaidan/stories/.hidden.md")).toBe(false);
    expect(isCanonicalPath("../noa-kaidan/stories/話.md")).toBe(false);
  });
});

describe("検証（題名・タグ・怖さ・日付）", () => {
  test("題名は1〜100字", () => {
    expect(titleField.safeParse("月夜の駅").success).toBe(true);
    expect(titleField.safeParse("").success).toBe(false);
    expect(titleField.safeParse("あ".repeat(101)).success).toBe(false);
  });

  test("タグは最大8件・各30字まで、重複は除去する", () => {
    expect(tagsField.parse(["月", "月", "駅"])).toEqual(["月", "駅"]);
    expect(tagsField.safeParse(Array(9).fill("x")).success).toBe(false);
    expect(tagsField.safeParse(["あ".repeat(31)]).success).toBe(false);
  });

  test("怖さレベルは1〜5の整数", () => {
    expect(fearLevelField.safeParse(1).success).toBe(true);
    expect(fearLevelField.safeParse(5).success).toBe(true);
    expect(fearLevelField.safeParse(0).success).toBe(false);
    expect(fearLevelField.safeParse(6).success).toBe(false);
    expect(fearLevelField.safeParse(2.5).success).toBe(false);
  });

  test("日付は実在する暦日か空文字だけ", () => {
    expect(isRealCalendarDate("2024-02-29")).toBe(true);
    expect(isRealCalendarDate("2025-02-29")).toBe(false);
    expect(toldOnField.safeParse("2026-12-25").success).toBe(true);
    expect(toldOnField.safeParse("").success).toBe(true);
    expect(toldOnField.safeParse("2026-02-31").success).toBe(false);
  });
});

describe("重複判定ハッシュ（メタデータ込み）", () => {
  const base: StoryHashInput = {
    title: "月夜の駅",
    summary: "終電のあとの話",
    body: "一行目\n二行目",
    tags: ["月", "駅"],
    fearLevel: 3,
    authorMuseId: TEST_AUTHOR_MUSE_ID,
    editorNote: "編集者より",
    toldOn: "2026-12-25",
  };

  test("改行コード・前後空白・タグ順序の違いは同一として扱う", async () => {
    const a = await contentHashOf(base);
    const b = await contentHashOf({
      ...base,
      title: " 月夜の駅 ",
      body: "一行目\r\n二行目\n",
      tags: ["駅", "月", "月"],
      editorNote: " 編集者より ",
    });
    expect(a).toBe(b);
    expect(normalizeStoryForHash({ ...base, tags: ["駅", "月"] }).tags).toEqual(["月", "駅"]);
  });

  test("メタデータのいずれかが異なれば別ハッシュになる", async () => {
    const a = await contentHashOf(base);
    const variants: StoryHashInput[] = [
      { ...base, title: "月夜の港" },
      { ...base, summary: "別のあらすじ" },
      { ...base, body: "一行目\n二行目。" },
      { ...base, tags: ["月"] },
      { ...base, fearLevel: 4 },
      { ...base, authorMuseId: OWNER_MUSE_ID },
      { ...base, editorNote: "別の編集者より" },
      { ...base, editorNote: "" },
      { ...base, toldOn: "2026-12-24" },
      { ...base, toldOn: "" },
    ];
    for (const variant of variants) {
      expect(await contentHashOf(variant)).not.toBe(a);
    }
  });

  test("全項目同一なら同じハッシュになる（重複登録されない）", async () => {
    expect(await contentHashOf({ ...base })).toBe(await contentHashOf(base));
  });
});

describe("matchesFilter（一覧の検索・絞り込み）", () => {
  const story = {
    title: "月夜の駅",
    summary: "終電のあとの話",
    body: "ホームに誰もいなかった。",
    tags: ["月", "駅"],
    fearLevel: 3,
  };

  test("検索語は題名・あらすじ・本文・タグに当たる", () => {
    expect(matchesFilter(story, { query: "終電" })).toBe(true);
    expect(matchesFilter(story, { query: "ホーム" })).toBe(true);
    expect(matchesFilter(story, { query: "港" })).toBe(false);
  });

  test("タグと怖さレベルで絞り込む", () => {
    expect(matchesFilter(story, { tag: "月" })).toBe(true);
    expect(matchesFilter(story, { tag: "海" })).toBe(false);
    expect(matchesFilter(story, { fearLevel: 3 })).toBe(true);
    expect(matchesFilter(story, { fearLevel: 5 })).toBe(false);
  });
});

describe("frequentTags（ページ上部のタグ絞り込み）", () => {
  test("2話以上に付いたタグだけを返す", () => {
    expect(
      frequentTags([
        ["当番", "夜"],
        ["当番", "潮"],
        ["空"],
      ]),
    ).toEqual(["当番"]);
  });

  test("同じ話の中の重複は1回として数える", () => {
    expect(frequentTags([["月", "月"], ["駅"]])).toEqual([]);
  });
});
