// アクションハンドラを通したDB操作のテスト。
//
// 純粋関数（domain.test.ts）だけでは、実際のDB状態遷移や一意制約の
// 効き方を確認できないため、インメモリSQLiteに初期マイグレーション
// （drizzle/0001_initial.sql）をそのまま適用し、Actions のハンドラを
// 直接呼んで検証する。正本ファイルの実削除は編集者エージェント側の
// 処理なので、ここではDB側の状態遷移と境界だけを確認する。

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Actions } from "./actions";
import * as schema from "./schema";

/** テスト専用の架空ID。実在のMuse IDは使わない。 */
const TEST_AUTHOR_MUSE_ID = "test-author-muse";

const editorViewer = { source: "local", delegate: "agent", isOwner: true };
const noaViewer = {
  source: "peer",
  delegate: "agent",
  role: "use",
  museId: TEST_AUTHOR_MUSE_ID,
  isOwner: false,
};

const pathA = "workspace/noa-kaidan/stories/2026-12-25-月夜の駅.md";
const pathB = "workspace/noa-kaidan/stories/2026-12-25-霧の港.md";
const pathC = "workspace/noa-kaidan/stories/2026-12-25-雪の宿.md";

type TestDb = ReturnType<typeof drizzle<typeof schema>>;

let sqlite: Database;
let db: TestDb;

function ctxFor(viewer: unknown) {
  return {
    viewer,
    db: () => db,
    invalidateQueries: () => {},
  } as never;
}

const editorCtx = () => ctxFor(editorViewer);

function appendArgs(overrides: Record<string, unknown> = {}) {
  return {
    title: "月夜の駅",
    summary: "終電のあとの話",
    body: "ホームに誰もいなかった。",
    tags: ["月", "駅"],
    fearLevel: 3,
    editorNote: "",
    toldOn: "2026-12-25",
    authorMuseId: TEST_AUTHOR_MUSE_ID,
    canonicalPath: pathA,
    ...overrides,
  } as never;
}

async function appendStory(overrides: Record<string, unknown> = {}) {
  return Actions.appendstory.handler(editorCtx(), appendArgs(overrides));
}

async function storyRow(id: number) {
  const rows = await db.select().from(schema.stories);
  return rows.find((row) => row.id === id);
}

async function allStories() {
  return db.select().from(schema.stories);
}

beforeEach(async () => {
  sqlite = new Database(":memory:");
  const migration = readFileSync(
    new URL("../../drizzle/0001_initial.sql", import.meta.url),
    "utf8",
  );
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim()) sqlite.exec(statement);
  }
  db = drizzle(sqlite, { schema });
  // 作者はマイグレーション初期値に含めない運用のため、テストでも
  // 所有者専用アクションで架空IDの作者を登録してから使う。
  await Actions.upsertauthor.handler(editorCtx(), {
    museId: TEST_AUTHOR_MUSE_ID,
    displayName: "ノワ",
    role: "author",
    enabled: true,
  } as never);
});

describe("canonical_path の一意性（正本ファイルは1話だけ）", () => {
  test("新規登録で、既に別の話に割り当てられたパスを拒否する", async () => {
    const a = await appendStory();
    await expect(
      appendStory({ title: "霧の港", body: "霧の中に船が見えた。", canonicalPath: pathA }),
    ).rejects.toThrow("既に別の話に割り当てられています");
    // 拒否された話は入らず、既存の対応関係も変わらない。
    const rows = await allStories();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(a.id);
    expect(rows[0]?.canonicalPath).toBe(pathA);
  });

  test("setcanonicalpath で、既に別の話に割り当てられたパスを拒否する", async () => {
    const a = await appendStory();
    const b = await appendStory({
      title: "霧の港",
      body: "霧の中に船が見えた。",
      canonicalPath: pathB,
    });
    await expect(
      Actions.setcanonicalpath.handler(editorCtx(), { id: b.id, canonicalPath: pathA } as never),
    ).rejects.toThrow("既に別の話に割り当てられています");
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);
    expect((await storyRow(b.id))?.canonicalPath).toBe(pathB);
  });

  test("同じ話への同じパスの再設定は冪等に通る", async () => {
    const a = await appendStory();
    const result = await Actions.setcanonicalpath.handler(editorCtx(), {
      id: a.id,
      canonicalPath: pathA,
    } as never);
    expect(result).toEqual({ ok: true, id: a.id, canonicalPath: pathA });
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);
  });

  test("冪等な重複登録では対応関係を書き換えず、別話のパス指定は拒否する", async () => {
    const a = await appendStory();
    await appendStory({ title: "霧の港", body: "霧の中に船が見えた。", canonicalPath: pathB });

    // 全項目同一＋同じパス: 既存が返る。
    const again = await appendStory();
    expect(again).toMatchObject({ id: a.id, created: false });

    // 全項目同一＋未割り当ての別パス: 既存が返り、対応付けは変わらない。
    const moved = await appendStory({ canonicalPath: pathC });
    expect(moved).toMatchObject({ id: a.id, created: false });
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);

    // 全項目同一でも、別話のパスを指定したら拒否する。
    await expect(appendStory({ canonicalPath: pathB })).rejects.toThrow(
      "既に別の話に割り当てられています",
    );
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);
    expect(await allStories()).toHaveLength(2);
  });

  test("DB側の部分一意インデックスが重複を弾き、空文字は複数許す", () => {
    const insert = (hash: string, canonicalPath: string) =>
      sqlite
        .prepare(
          "INSERT INTO stories (title, body, fear_level, content_hash, canonical_path, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("題名", "本文", 3, hash, canonicalPath, 0);
    insert("hash-1", pathA);
    // アプリ検証をすり抜けてもDB制約で弾かれる。
    expect(() => insert("hash-2", pathA)).toThrow();
    // 未対応付け（空文字）は複数あってよい。
    insert("hash-3", "");
    insert("hash-4", "");
    const count = sqlite.prepare("SELECT COUNT(*) AS n FROM stories").get() as { n: number };
    expect(count.n).toBe(3);
  });
});

describe("setcanonicalpath の対応付け変更可否（既存の対応関係を上書きしない）", () => {
  // 作者本人の直接登録で、対応付けなしの話を作る。
  async function appendUnassignedStory() {
    const direct = await Actions.appendstory.handler(
      ctxFor(noaViewer),
      appendArgs({ authorMuseId: undefined, canonicalPath: undefined }),
    );
    expect((await storyRow(direct.id))?.canonicalPath).toBe("");
    return direct;
  }

  test("未対応付けの話に未使用パスを設定できる", async () => {
    const direct = await appendUnassignedStory();
    const result = await Actions.setcanonicalpath.handler(editorCtx(), {
      id: direct.id,
      canonicalPath: pathA,
    } as never);
    expect(result).toEqual({ ok: true, id: direct.id, canonicalPath: pathA });
    const row = await storyRow(direct.id);
    expect(row?.canonicalPath).toBe(pathA);
    expect(row?.canonicalHash).toBe(row?.contentHash);
  });

  test("対応付け済みの話に同じパスを再設定できる", async () => {
    const a = await appendStory();
    const result = await Actions.setcanonicalpath.handler(editorCtx(), {
      id: a.id,
      canonicalPath: pathA,
    } as never);
    expect(result).toEqual({ ok: true, id: a.id, canonicalPath: pathA });
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);
  });

  test("対応付け済みの話に別の未使用パスを指定すると拒否され、元のパスが維持される", async () => {
    const a = await appendStory();
    const before = await storyRow(a.id);
    await expect(
      Actions.setcanonicalpath.handler(editorCtx(), { id: a.id, canonicalPath: pathC } as never),
    ).rejects.toThrow("既存の対応関係は上書きできない");
    const after = await storyRow(a.id);
    expect(after?.canonicalPath).toBe(pathA);
    expect(after?.canonicalHash).toBe(before?.canonicalHash);
    // 拒否されたパスはどの話にも割り当てられていない。
    expect((await allStories()).some((row) => row.canonicalPath === pathC)).toBe(false);
  });

  test("対応付け済みの話に別の話が使用中のパスを指定しても拒否され、双方の対応関係が維持される", async () => {
    const a = await appendStory();
    const b = await appendStory({
      title: "霧の港",
      body: "霧の中に船が見えた。",
      canonicalPath: pathB,
    });
    await expect(
      Actions.setcanonicalpath.handler(editorCtx(), { id: a.id, canonicalPath: pathB } as never),
    ).rejects.toThrow("既に別の話に割り当てられています");
    expect((await storyRow(a.id))?.canonicalPath).toBe(pathA);
    expect((await storyRow(b.id))?.canonicalPath).toBe(pathB);
  });
});

describe("削除アクションのDB状態遷移", () => {
  test("deletestory 後は削除待ちとなり、一覧・本文取得から除外される", async () => {
    const a = await appendStory();
    const before = await Actions.liststories.handler(editorCtx(), {
      query: "",
      tag: "",
      fearLevel: null,
    } as never);
    expect(before.stories.map((s) => s.id)).toEqual([a.id]);
    const got = await Actions.getstory.handler(editorCtx(), { id: a.id } as never);
    expect(got.story?.id).toBe(a.id);

    const started = await Actions.deletestory.handler(editorCtx(), { id: a.id } as never);
    expect(started).toMatchObject({ pending: true, canonicalPath: pathA });
    expect((await storyRow(a.id))?.deletionState).toBe("pending");

    const after = await Actions.liststories.handler(editorCtx(), {
      query: "",
      tag: "",
      fearLevel: null,
    } as never);
    expect(after.stories).toHaveLength(0);
    const gone = await Actions.getstory.handler(editorCtx(), { id: a.id } as never);
    expect(gone.story).toBeNull();
    const pending = await Actions.listpendingdeletions.handler(editorCtx(), {} as never);
    expect(pending.stories.map((s) => s.id)).toEqual([a.id]);
  });

  test("confirmstorydeletion(true) でDBレコードが削除される", async () => {
    const a = await appendStory();
    await Actions.deletestory.handler(editorCtx(), { id: a.id } as never);
    const confirmed = await Actions.confirmstorydeletion.handler(editorCtx(), {
      id: a.id,
      fileDeleted: true,
      error: "",
    } as never);
    expect(confirmed).toMatchObject({ deleted: true, state: "deleted" });
    expect(await storyRow(a.id)).toBeUndefined();
    const pending = await Actions.listpendingdeletions.handler(editorCtx(), {} as never);
    expect(pending.stories).toHaveLength(0);
    // 削除済みの話への確定報告はできない。
    await expect(
      Actions.confirmstorydeletion.handler(editorCtx(), {
        id: a.id,
        fileDeleted: true,
        error: "",
      } as never),
    ).rejects.toThrow("削除待ちではありません");
  });

  test("confirmstorydeletion(false) ではDBレコードが残り、再試行できる", async () => {
    const a = await appendStory();
    await Actions.deletestory.handler(editorCtx(), { id: a.id } as never);
    const failed = await Actions.confirmstorydeletion.handler(editorCtx(), {
      id: a.id,
      fileDeleted: false,
      error: "ファイルが見つかりませんでした。",
    } as never);
    expect(failed).toMatchObject({ deleted: false, state: "failed" });
    const row = await storyRow(a.id);
    expect(row?.deletionState).toBe("failed");
    expect(row?.deletionError).toBe("ファイルが見つかりませんでした。");
    expect(row?.canonicalPath).toBe(pathA);

    // 失敗状態では確定報告を受け付けない。
    await expect(
      Actions.confirmstorydeletion.handler(editorCtx(), {
        id: a.id,
        fileDeleted: true,
        error: "",
      } as never),
    ).rejects.toThrow("削除待ちではありません");

    // deletestory で再試行し、今度は成功確定まで進める。
    const retried = await Actions.deletestory.handler(editorCtx(), { id: a.id } as never);
    expect(retried.pending).toBe(true);
    expect((await storyRow(a.id))?.deletionState).toBe("pending");
    const confirmed = await Actions.confirmstorydeletion.handler(editorCtx(), {
      id: a.id,
      fileDeleted: true,
      error: "",
    } as never);
    expect(confirmed.deleted).toBe(true);
    expect(await storyRow(a.id)).toBeUndefined();
  });

  test("削除待ちでないレコードに確定処理を実行できない", async () => {
    const a = await appendStory();
    await expect(
      Actions.confirmstorydeletion.handler(editorCtx(), {
        id: a.id,
        fileDeleted: true,
        error: "",
      } as never),
    ).rejects.toThrow("削除待ちではありません");
    // レコードは通常状態のまま残る。
    const row = await storyRow(a.id);
    expect(row?.deletionState).toBe("");
    expect(row?.hidden).toBe(0);
  });

  test("正本対応付けが無い話は削除を開始できず、一覧に残る", async () => {
    // 作者本人の直接登録は対応付けなしで入る。
    const direct = await Actions.appendstory.handler(
      ctxFor(noaViewer),
      appendArgs({ authorMuseId: undefined, canonicalPath: undefined }),
    );
    expect((await storyRow(direct.id))?.canonicalPath).toBe("");
    await expect(
      Actions.deletestory.handler(editorCtx(), { id: direct.id } as never),
    ).rejects.toThrow("対応付けが無いため");
    const list = await Actions.liststories.handler(editorCtx(), {
      query: "",
      tag: "",
      fearLevel: null,
    } as never);
    expect(list.stories.map((s) => s.id)).toEqual([direct.id]);
  });
});

describe("非表示の再登録と解除（unhidestory）", () => {
  const readerViewer = {
    source: "peer",
    delegate: "agent",
    role: "view",
    museId: TEST_AUTHOR_MUSE_ID,
    isOwner: false,
  };
  const pageViewer = { source: "local", isOwner: true };
  const sharedLinkViewer = { source: "cloudflare", isOwner: false };

  test("重複登録では非表示が維持され、応答の hidden で判別できる", async () => {
    const a = await appendStory();
    expect(a).toMatchObject({ created: true, hidden: false });

    await Actions.hidestory.handler(editorCtx(), { id: a.id } as never);
    expect((await storyRow(a.id))?.hidden).toBe(1);

    // 全項目同一の再登録は既存IDを返し、非表示は自動解除されない。
    const again = await appendStory();
    expect(again).toMatchObject({ id: a.id, created: false, hidden: true });
    expect((await storyRow(a.id))?.hidden).toBe(1);
    const list = await Actions.liststories.handler(editorCtx(), {
      query: "",
      tag: "",
      fearLevel: null,
    } as never);
    expect(list.stories).toHaveLength(0);
  });

  test("所有者だけが非表示を解除でき、解除後は一覧・本文に戻る", async () => {
    const a = await appendStory();
    await Actions.hidestory.handler(editorCtx(), { id: a.id } as never);

    // 読者（view）・一般作者（use）・ページ直接・共有リンク相当は不可。
    for (const viewer of [readerViewer, noaViewer, pageViewer, sharedLinkViewer]) {
      await expect(
        Actions.unhidestory.handler(ctxFor(viewer), { id: a.id } as never),
      ).rejects.toThrow("所有者側");
      expect((await storyRow(a.id))?.hidden).toBe(1);
    }

    const result = await Actions.unhidestory.handler(editorCtx(), { id: a.id } as never);
    expect(result).toEqual({ ok: true, id: a.id, hidden: false, changed: true });
    expect((await storyRow(a.id))?.hidden).toBe(0);
    const list = await Actions.liststories.handler(editorCtx(), {
      query: "",
      tag: "",
      fearLevel: null,
    } as never);
    expect(list.stories.map((s) => s.id)).toEqual([a.id]);
    const got = await Actions.getstory.handler(editorCtx(), { id: a.id } as never);
    expect(got.story?.id).toBe(a.id);

    // 既に表示中の話への解除は冪等に成功する。
    const again = await Actions.unhidestory.handler(editorCtx(), { id: a.id } as never);
    expect(again).toEqual({ ok: true, id: a.id, hidden: false, changed: false });
    expect((await storyRow(a.id))?.hidden).toBe(0);
  });

  test("存在しない話と削除処理中の話は解除できない", async () => {
    await expect(
      Actions.unhidestory.handler(editorCtx(), { id: 9999 } as never),
    ).rejects.toThrow("対象の話がありません");

    const a = await appendStory();
    await Actions.deletestory.handler(editorCtx(), { id: a.id } as never);
    expect((await storyRow(a.id))?.deletionState).toBe("pending");
    await expect(
      Actions.unhidestory.handler(editorCtx(), { id: a.id } as never),
    ).rejects.toThrow("削除処理中");
    // 削除待ちのまま非表示で、一覧にも戻らない。
    expect((await storyRow(a.id))?.hidden).toBe(1);
    expect((await storyRow(a.id))?.deletionState).toBe("pending");

    // 削除失敗（failed）の間も解除できない。
    await Actions.confirmstorydeletion.handler(editorCtx(), {
      id: a.id,
      fileDeleted: false,
      error: "ファイルが見つかりませんでした。",
    } as never);
    expect((await storyRow(a.id))?.deletionState).toBe("failed");
    await expect(
      Actions.unhidestory.handler(editorCtx(), { id: a.id } as never),
    ).rejects.toThrow("削除処理中");
    expect((await storyRow(a.id))?.hidden).toBe(1);
    expect((await storyRow(a.id))?.deletionState).toBe("failed");
  });
});
