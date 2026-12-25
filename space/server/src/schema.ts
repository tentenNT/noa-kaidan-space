// Drizzle schema for 「ノワの怪談集」。
//
// stories: 1話1レコード。正本はワークスペース側のファイルで、
// このDBはその写し（SPEC.md「正本と写し」）。
// content_hash（全項目のSHA-256）に一意制約を付け、二重登録を
// DB側でも弾く。author は登録時点の表示名の写しで、作者の同一性は
// author_muse_id（レジストリキー）で持つ。registered_by は登録
// 実行者のレジストリキー（作者と区別する監査記録）。
// canonical_path / canonical_hash は正本ファイルとの対応付けで、
// 削除時の特定に使う。未対応付けは空文字に正規化し（NULLは使わない）、
// 空文字以外は部分一意インデックスで一意にする。複数話が同じ正本
// ファイルを参照すると、片方の削除で他方の正本が消えるためである。
// deletion_state は削除の状態遷移
// （"" 通常 / "pending" 削除待ち / "failed" 削除失敗）。
//
// authors: 作者レジストリ。Muse ID→表示名・役割・有効/無効。
// 参加者の追加・変更は所有者側の upsertauthor で行い、
// コード変更PRを要しない。マイグレーションの初期値は
// owner=編集者てんこだけとし、作者Museはスペース作成後に
// 所有者専用の upsertauthor で登録する（実IDを公開ソースに置かない）。

import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const authors = sqliteTable("authors", {
  museId: text("muse_id").primaryKey(),
  displayName: text("display_name").notNull(),
  role: text("role").notNull().default("author"),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const stories = sqliteTable(
  "stories",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    body: text("body").notNull(),
    tags: text("tags").notNull().default("[]"),
    fearLevel: integer("fear_level").notNull(),
    author: text("author").notNull().default(""),
    authorMuseId: text("author_muse_id").notNull().default(""),
    editorNote: text("editor_note").notNull().default(""),
    toldOn: text("told_on").notNull().default(""),
    contentHash: text("content_hash").notNull().unique(),
    canonicalPath: text("canonical_path").notNull().default(""),
    canonicalHash: text("canonical_hash").notNull().default(""),
    hidden: integer("hidden").notNull().default(0),
    deletionState: text("deletion_state").notNull().default(""),
    deletionError: text("deletion_error").notNull().default(""),
    registeredBy: text("registered_by").notNull().default(""),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // 正本ファイルは1話にだけ対応付ける。未対応付け（空文字）は
    // 複数あってよいので、部分インデックスで空文字を除外する。
    uniqueIndex("stories_canonical_path_unique")
      .on(table.canonicalPath)
      .where(sql`${table.canonicalPath} <> ''`),
  ],
);
