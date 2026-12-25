import { z } from "zod";

// 「ノワの怪談集」の認可と検証の純粋関数（SPEC.md）。
//
// 役割分離: 編集者てんこ、作者（初版はノワ、将来は複数のMuse）、
// 読者（viewのみ）、所有者。
//
// 投稿者は固定しない。サーバーが信頼できるViewer情報から実行者を
// 識別し、作者レジストリ（DBの authors テーブル）で表示作者名と
// 役割を決める。クライアントから渡された作者名は受け付けない
// （リクエストスキーマに作者名の項目自体が無い）。
//
// space-sdk の Viewer 型（server-contract.d.ts）:
// - 所有者のClaude（てんこ）がチャットや定期仕事から実行した場合だけ
//   LocalViewer に delegate（"agent" | "schedule"）が付き、
//   isOwner が true になる。LocalViewer に museId は無いため、
//   所有者Claudeはレジストリのキー "owner" で表す。
// - 接続相手のClaudeが自分の側から実行する場合は PeerViewer
//   （museId・name・role、delegate="agent"）。
// - 所有者のClaudeが接続相手のために実行する場合は LocalViewer に
//   onBehalfOf（museId・name・role）が付き isOwner は false。
// - 人がページから直接APIを呼んだ場合は delegate が付かず、
//   共有リンク（CloudflareViewer）にも delegate は無い。
//   どちらも書き込み実行者としては扱わない。

export type ViewerLike =
  | {
      source: string;
      isOwner?: boolean;
      delegate?: string;
      role?: string;
      museId?: string;
      name?: string;
      onBehalfOf?: { source?: string; museId?: string; name?: string; role?: string } | null;
    }
  | null
  | undefined;

/** 所有者Claude（編集者てんこ）のレジストリキー。LocalViewerにmuseIdが無いため。 */
export const OWNER_MUSE_ID = "owner";
/** 正本ファイルを置くディレクトリ。ホームディレクトリをルートとする相対パスで表し、削除対象をここに限定する。 */
export const CANONICAL_DIR = "workspace/noa-kaidan/stories";

export type AuthorRole = "editor" | "author";

export interface AuthorEntry {
  museId: string;
  displayName: string;
  role: AuthorRole;
  enabled: boolean;
}

/** 書き込みを実行しているClaude。識別できない場合は null。 */
export interface Executor {
  /** レジストリキー（所有者Claudeは "owner"、接続相手は museId）。 */
  key: string;
  kind: "owner" | "peer";
}

/** 所有者側のClaude（編集者てんこ）が実行しているか。 */
export function isOwnerClaudeViewer(viewer: ViewerLike): boolean {
  return (
    viewer != null &&
    viewer.source === "local" &&
    (viewer.delegate === "agent" || viewer.delegate === "schedule") &&
    viewer.isOwner === true &&
    !viewer.onBehalfOf
  );
}

/**
 * Viewerから書き込み実行者を導出する。
 * - 所有者Claude: key="owner"
 * - use/edit権限の接続相手Claude（PeerViewer、または onBehalfOf 付き）:
 *   key=museId
 * - view権限、ページ直接操作（delegateなし）、共有リンク、
 *   viewerなし: null（書き込み不可）
 */
export function executorOf(viewer: ViewerLike): Executor | null {
  if (isOwnerClaudeViewer(viewer)) return { key: OWNER_MUSE_ID, kind: "owner" };
  if (viewer == null) return null;
  if (
    viewer.source === "peer" &&
    viewer.delegate === "agent" &&
    (viewer.role === "use" || viewer.role === "edit") &&
    viewer.museId
  ) {
    return { key: viewer.museId, kind: "peer" };
  }
  if (
    viewer.source === "local" &&
    viewer.delegate === "agent" &&
    viewer.onBehalfOf?.museId &&
    (viewer.onBehalfOf.role === "use" || viewer.onBehalfOf.role === "edit")
  ) {
    return { key: viewer.onBehalfOf.museId, kind: "peer" };
  }
  return null;
}

/** 非表示・非表示解除・削除・レジストリ管理を実行できるか（所有者側だけ）。 */
export function canModerateStories(viewer: ViewerLike): boolean {
  return isOwnerClaudeViewer(viewer);
}

// --- 検証 -----------------------------------------------------------------

/** 日付は YYYY-MM-DD の文字列で持ち、実在する暦日だけを受け付ける。 */
export function isRealCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(2000, month - 1, day));
  d.setUTCFullYear(year);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export const toldOnField = z
  .union([
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "toldOn は YYYY-MM-DD 形式で渡してください")
      .refine(isRealCalendarDate, "toldOn は実在する日付で渡してください"),
    z.literal(""),
  ])
  .default("");

export const titleField = z.string().trim().min(1, "題名が必要です").max(100);
export const summaryField = z.string().trim().max(300).default("");
export const bodyField = z.string().min(1, "本文が必要です").max(30000);
export const editorNoteField = z.string().trim().max(1000).default("");
export const fearLevelField = z.number().int().min(1).max(5);
export const tagsField = z
  .array(z.string().trim().min(1).max(30))
  .max(8)
  .default([])
  .transform((tags) => [...new Set(tags)]);
/** 作者指定はレジストリキー（Muse ID）だけ。表示名は受け付けない。 */
export const authorMuseIdField = z.string().trim().min(1).max(128).optional();
/** 正本ファイルのワークスペース相対パス。対応付けは編集者だけが行う。 */
export const canonicalPathField = z.string().trim().max(300).optional();

/**
 * appendstory のリクエスト。作者名の項目は無い（渡されても捨てられる）。
 * 作者は authorMuseId（レジストリキー）でだけ指定でき、表示名は
 * サーバーがレジストリから決める。
 */
export const appendStoryRequest = z.object({
  title: titleField,
  summary: summaryField,
  body: bodyField,
  tags: tagsField,
  fearLevel: fearLevelField,
  editorNote: editorNoteField,
  toldOn: toldOnField,
  authorMuseId: authorMuseIdField,
  canonicalPath: canonicalPathField,
});
export type AppendStoryArgs = z.infer<typeof appendStoryRequest>;

/**
 * 正本ファイルのパスとして安全か。
 * 削除対象を CANONICAL_DIR 配下の .md ファイルに限定し、
 * ".." や絶対パスで範囲外を指せないようにする。
 */
export function isCanonicalPath(path: string): boolean {
  if (!path.startsWith(`${CANONICAL_DIR}/`)) return false;
  if (!path.endsWith(".md")) return false;
  const rest = path.slice(CANONICAL_DIR.length + 1);
  if (rest.length === 0 || rest.includes("/") || rest.includes("\\")) return false;
  if (rest === ".md" || rest.startsWith(".")) return false;
  return true;
}

// --- 登録の認可解決 ---------------------------------------------------------

export type AppendResolution =
  | {
      ok: true;
      executor: Executor;
      executorEntry: AuthorEntry;
      author: AuthorEntry;
      canonicalPath: string;
    }
  | { ok: false; error: string };

/**
 * 登録の実行者と作者を、Viewerと作者レジストリから解決する。
 *
 * - 実行者はレジストリに有効な登録が無ければ登録できない
 *   （use権限があっても未許可のMuseは弾く）。
 * - 作者指定が無ければ作者＝実行者（作者本人の直接登録）。
 * - 他者を作者に指定できるのは役割 editor の実行者だけ
 *   （編集者による代理登録）。非編集者は他者を騙れない。
 * - 「編集者より」（editorNote）は editor の実行者だけが付けられる。
 * - 正本ファイルの対応付け（canonicalPath）は editor だけが行い、
 *   editor が登録する場合は必須（正本ファイルを作ってから登録する）。
 *   作者本人の直接登録では付けられない（編集者が後から対応付ける）。
 */
export function resolveAppend(input: {
  viewer: ViewerLike;
  authors: AuthorEntry[];
  authorMuseId?: string;
  editorNote?: string;
  canonicalPath?: string;
}): AppendResolution {
  const executor = executorOf(input.viewer);
  if (!executor) {
    return {
      ok: false,
      error:
        "この操作は許可されたMuse経由でだけできます。ページからの直接操作、共有リンク、view権限では登録できません。",
    };
  }
  const byId = new Map(input.authors.map((a) => [a.museId, a]));
  const executorEntry = byId.get(executor.key);
  if (!executorEntry || !executorEntry.enabled) {
    return { ok: false, error: "このMuseは投稿を許可されていません。" };
  }
  const authorKey = input.authorMuseId ?? executor.key;
  const author = byId.get(authorKey);
  if (!author || !author.enabled) {
    return { ok: false, error: "指定された作者は登録されていないか、無効になっています。" };
  }
  if (authorKey !== executor.key && executorEntry.role !== "editor") {
    return { ok: false, error: "他の作者の名前で登録できるのは編集者だけです。" };
  }
  if ((input.editorNote ?? "").trim() !== "" && executorEntry.role !== "editor") {
    return { ok: false, error: "「編集者より」を付けられるのは編集者だけです。" };
  }
  const canonicalPath = (input.canonicalPath ?? "").trim();
  if (executorEntry.role === "editor") {
    if (!canonicalPath) {
      return {
        ok: false,
        error: "編集者による登録では、正本ファイルを作り canonicalPath を指定してください。",
      };
    }
    if (!isCanonicalPath(canonicalPath)) {
      return {
        ok: false,
        error: `canonicalPath は ${CANONICAL_DIR}/ 配下の .md ファイルを指定してください。`,
      };
    }
  } else if (canonicalPath) {
    return {
      ok: false,
      error: "正本ファイルの対応付けは編集者が行います。canonicalPath は指定しないでください。",
    };
  }
  return { ok: true, executor, executorEntry, author, canonicalPath };
}

/**
 * 作者レジストリへの追加・変更が安全か。
 * 所有者Claudeの項目（"owner"）は無効化も役割変更もできない
 * （編集者を失って管理不能になるのを防ぐ）。
 */
export function validateAuthorUpsert(input: {
  museId: string;
  displayName: string;
  role: AuthorRole;
  enabled: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (!input.museId.trim() || /\s/.test(input.museId)) {
    return { ok: false, error: "museId が不正です。" };
  }
  if (!input.displayName.trim()) {
    return { ok: false, error: "表示名が必要です。" };
  }
  if (input.museId === OWNER_MUSE_ID && (!input.enabled || input.role !== "editor")) {
    return { ok: false, error: "編集者（owner）は無効化も役割変更もできません。" };
  }
  return { ok: true };
}

// --- 削除の状態遷移 ---------------------------------------------------------
//
// スペースのサーバーはワークスペースのファイルを直接削除できない
// （ctx にファイル削除の手段が無い。あるのは DB・blobs・agent・
// inference・tool）。そのため削除は状態遷移として設計する:
//
//   通常 --deletestory--> 削除待ち（pending、非表示になる）
//   削除待ち --編集者が正本ファイルを削除--> confirmstorydeletion(true)
//     --> DBレコード削除（完了）
//   削除待ち --ファイル削除失敗／対応不明--> confirmstorydeletion(false)
//     --> 削除失敗（failed、非表示のまま、DBレコードは残る）
//   削除失敗 --deletestory--> 削除待ち（再試行）
//
// 正本ファイルの対応付け（canonical_path）が無い話は、対応関係が
// 不明なため削除を開始せずエラーにする（安全側）。

export type DeletionState = "" | "pending" | "failed";

export type DeletionPlan =
  | { action: "begin" }
  | { action: "already-pending" }
  | { action: "abort"; error: string };

export function planDeletion(row: {
  canonicalPath: string;
  deletionState: string;
}): DeletionPlan {
  if (!row.canonicalPath || !isCanonicalPath(row.canonicalPath)) {
    return {
      action: "abort",
      error:
        "正本ファイルとの対応付けが無いため、削除を中止しました。編集者が正本ファイルを用意して対応付けてから削除してください。",
    };
  }
  if (row.deletionState === "pending") return { action: "already-pending" };
  return { action: "begin" };
}

/** 削除確定の報告を受け付けられる状態か（削除待ちのときだけ）。 */
export function canConfirmDeletion(row: { deletionState: string }): boolean {
  return row.deletionState === "pending";
}

/** ファイル削除の成否を受けた次の状態。成功時はDBレコード自体を消す。 */
export function nextDeletionState(fileDeleted: boolean): "deleted" | "failed" {
  return fileDeleted ? "deleted" : "failed";
}

// --- 非表示解除 -------------------------------------------------------------
//
// 同一内容の再登録では非表示を自動解除しない（意図しない再公開を
// 防ぐ）。誤操作で非表示にした話の復旧は、所有者側だけが実行できる
// 明示的な unhidestory で行う。削除処理中（削除待ち・削除失敗）の話は
// 解除して一覧へ戻さない。既に表示中の話への解除は冪等に成功とする。

export type UnhidePlan =
  | { action: "unhide" }
  | { action: "already-visible" }
  | { action: "abort"; error: string };

export function planUnhide(
  row: { hidden: number; deletionState: string } | null | undefined,
): UnhidePlan {
  if (!row) return { action: "abort", error: "対象の話がありません。" };
  if (row.deletionState !== "") {
    return {
      action: "abort",
      error: "削除処理中の話は非表示を解除できません。削除の確定または再試行を先に行ってください。",
    };
  }
  if (row.hidden === 0) return { action: "already-visible" };
  return { action: "unhide" };
}

// --- 重複判定ハッシュ -------------------------------------------------------
//
// 題名・あらすじ・本文・タグ・怖さレベル・作者（レジストリキー）・
// 「編集者より」・語られた日付の全項目を対象にする。
// メタデータだけ異なる作品は別登録、全項目同一だけが重複。
//
// 正規化ルール:
// - 文字列は Unicode NFC に揃え、改行コード（CRLF/CR）を LF にし、
//   前後の空白を除く（本文も含む。内部の空白・改行は保持する）
// - タグは各要素を正規化し、重複を除き、コードポイント順に並べる
// - 怖さレベルは数値、語られた日付は YYYY-MM-DD 文字列（無ければ ""）
// - 上記を固定キー順のJSONにシリアライズしてSHA-256を取る

export interface StoryHashInput {
  title: string;
  summary: string;
  body: string;
  tags: string[];
  fearLevel: number;
  authorMuseId: string;
  editorNote: string;
  toldOn: string;
}

function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function normalizeStoryForHash(input: StoryHashInput): {
  v: number;
  title: string;
  summary: string;
  body: string;
  tags: string[];
  fearLevel: number;
  authorMuseId: string;
  editorNote: string;
  toldOn: string;
} {
  const tags = [...new Set(input.tags.map((t) => normalizeText(t)).filter((t) => t !== ""))].sort();
  return {
    v: 1,
    title: normalizeText(input.title),
    summary: normalizeText(input.summary),
    body: normalizeText(input.body),
    tags,
    fearLevel: input.fearLevel,
    authorMuseId: input.authorMuseId.trim(),
    editorNote: normalizeText(input.editorNote),
    toldOn: input.toldOn.trim(),
  };
}

/** 全項目のSHA-256（16進）。WebCrypto はローカル／Cloudflare 両対応。 */
export async function contentHashOf(input: StoryHashInput): Promise<string> {
  const serialized = JSON.stringify(normalizeStoryForHash(input));
  const bytes = new TextEncoder().encode(serialized);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 一覧の検索・絞り込み（小規模前提でサーバー側のメモリ内判定）。 */
export function matchesFilter(
  story: { title: string; summary: string; body: string; tags: string[]; fearLevel: number },
  filter: { query?: string; tag?: string; fearLevel?: number },
): boolean {
  if (filter.tag && !story.tags.includes(filter.tag)) return false;
  if (filter.fearLevel != null && story.fearLevel !== filter.fearLevel) return false;
  const q = (filter.query ?? "").trim().toLowerCase();
  if (!q) return true;
  const haystack = [story.title, story.summary, story.body, ...story.tags]
    .join("\n")
    .toLowerCase();
  return haystack.includes(q);
}

/**
 * ページ上部のタグ絞り込みに出すタグ。
 * 2話以上に付いたタグだけを返し、1話だけのタグは各作品の表示に留める。
 * 同じ話の中で重複したタグは1回として数える。
 */
export function frequentTags(tagLists: string[][]): string[] {
  const counts = new Map<string, number>();
  for (const tags of tagLists) {
    for (const tag of new Set(tags)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([tag]) => tag)
    .sort();
}
