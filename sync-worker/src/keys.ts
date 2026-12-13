/**
 * Document keys are derived exclusively on the Worker side: the client never
 * sends a key, it only picks a route (+ `part` for history).
 *
 * Layout (one user can only ever touch its own prefix):
 *   users/<sha256hex(sub)>/settings-v1.json
 *   users/<sha256hex(sub)>/history-watch-v1.json
 *   users/<sha256hex(sub)>/history-collections-v1.json
 *
 * The history split was measured in docs/sync-measurement.md (slice 0).
 */

export const DOC_KINDS = [
  "settings",
  "history-watch",
  "history-collections",
] as const;

export type DocKind = (typeof DOC_KINDS)[number];

export type HistoryPart = "watch" | "collections";

const DOC_FILENAMES: Record<DocKind, string> = {
  settings: "settings-v1.json",
  "history-watch": "history-watch-v1.json",
  "history-collections": "history-collections-v1.json",
};

const HISTORY_DOC_KINDS: Record<HistoryPart, DocKind> = {
  watch: "history-watch",
  collections: "history-collections",
};

/** Prefix owned by a single Google account: `users/<hash>/`. */
export function userPrefix(userHash: string): string {
  return `users/${userHash}/`;
}

/** Full R2 key for a document kind, always inside the caller's own prefix. */
export function resolveDocKey(kind: DocKind, userHash: string): string {
  return `${userPrefix(userHash)}${DOC_FILENAMES[kind]}`;
}

/**
 * Validates the `part` query parameter. A missing (null) or empty value means
 * "watch" so old clients keep working; anything unknown is rejected (400).
 */
export function resolveHistoryPart(part: string | null): HistoryPart | null {
  if (part === null || part === "") return "watch";
  if (part === "watch" || part === "collections") return part;
  return null;
}

export function historyDocKind(part: HistoryPart): DocKind {
  return HISTORY_DOC_KINDS[part];
}

export function docFilename(kind: DocKind): string {
  return DOC_FILENAMES[kind];
}
