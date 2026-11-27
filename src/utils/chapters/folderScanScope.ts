/**
 * Which folder the chapter feature acts on, plus where that choice is stored.
 *
 * ## Why this is not just a `useState` in the settings panel
 *
 * A folder choice is a PREFERENCE, not view state: the user picks "scan this
 * folder's chapters" once and expects the same folder the next time Settings
 * opens, and the scan itself needs the id before any render. So the value lives
 * in localStorage under a per-account key, exactly like the per-category
 * actions (`store/skipSegmentsStore`) and for the same reason: it describes what
 * this installation should do, and a second Google account must not inherit it.
 *
 * ## Why a separate module and not a few lines inline
 *
 * The candidate list has one real rule — never offer the Drive root sentinel as
 * a scan target — and the storage has one real rule — refuse to persist without
 * a settled account. Both are worth a test, and neither belongs in a component
 * that would then need Dexie/localStorage mocked just to assert it.
 */

import {
  DEFAULT_USER_EMAIL,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "../storageKeys";
import { ROOT_FOLDER_ID } from "../driveConstants";
import type { RootFolder } from "../rootFolders";

/**
 * Storage prefix for the chosen chapter folder. Versioned like the other
 * persisted preferences: a shape change is a new prefix, so an old value is
 * ignored rather than reinterpreted as a folder id.
 */
export const CHAPTER_SCOPE_FOLDER_KEY_PREFIX = "drplay_chapter_scope_v1";

/** One selectable folder: the same shape `RootFolder` uses (id + name). */
export type ChapterScopeFolder = RootFolder;

/** The storage key of one account's chapter-folder choice. */
export function chapterScopeFolderKey(userEmail: string): string {
  return `${CHAPTER_SCOPE_FOLDER_KEY_PREFIX}:${userEmail}`;
}

/**
 * The folders a scan may target, in the order the picker shows them.
 *
 * `roots` = the configured library roots (already ordered, primary first) and
 * `current` = the folder open in the explorer, which is the one a user is most
 * likely to mean when they have not configured roots (a plain My Drive install
 * has none). Deduplicated by id, because the current folder is usually one of
 * the roots and offering it twice would let the picker show two identical rows
 * with different selected states.
 *
 * `ROOT_FOLDER_ID` ("root") is dropped on purpose: it is Drive's sentinel for
 * the whole of My Drive, so a scan against it would list every video in the
 * account — thousands of files against a per-user quota, from a button that
 * looked like it covered one folder.
 */
export function buildChapterScopeFolders(
  roots: readonly RootFolder[],
  current: RootFolder | null,
): ChapterScopeFolder[] {
  const folders: ChapterScopeFolder[] = [];
  const seen = new Set<string>();
  const candidates = current === null ? [...roots] : [...roots, current];
  for (const candidate of candidates) {
    if (candidate.id === ROOT_FOLDER_ID) continue;
    if (candidate.id === "") continue;
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    folders.push({ id: candidate.id, name: candidate.name });
  }
  return folders;
}

/**
 * The stored choice, exactly as persisted, or `null` when nothing usable is
 * stored.
 *
 * Separate from the validated read below because the picker's candidate list is
 * populated ASYNCHRONOUSLY (the roots hydrate after boot, and the open folder
 * arrives with the first explorer listing). Validating against the list at the
 * moment a component mounts would therefore throw away a perfectly good stored
 * choice on a cold start that landed directly on Settings; the component keeps
 * the raw id and validates it on every render instead.
 */
export function readStoredChapterFolderId(userEmail: string): string | null {
  if (userEmail === "" || userEmail === DEFAULT_USER_EMAIL) return null;
  const stored = safeLocalStorageGet(
    chapterScopeFolderKey(userEmail),
    "chapter-scope-read",
    "chapters/folderScanScope",
  );
  if (stored === null || stored === "") return null;
  return stored;
}

/**
 * The stored choice, or `null` when nothing usable is stored.
 *
 * `available` is the list the picker is about to render: a stored id that is no
 * longer in it (the folder was removed from the roots, or the account changed)
 * is treated as "not chosen" rather than returned as a selection the UI cannot
 * display. That keeps "no scope" and "a scope the user can see" the only two
 * states the panel has to handle.
 */
export function readChapterScopeFolder(
  userEmail: string,
  available: readonly ChapterScopeFolder[],
): string | null {
  const stored = readStoredChapterFolderId(userEmail);
  if (stored === null) return null;
  return available.some((folder) => folder.id === stored) ? stored : null;
}

/**
 * Persist the choice. A blank id CLEARS it (the user selected nothing), and an
 * unsettled account is refused — the same sentinel rule the caches apply, so a
 * value written during the userinfo window can never leak between accounts.
 */
export function writeChapterScopeFolder(
  userEmail: string,
  folderId: string,
): void {
  if (userEmail === "" || userEmail === DEFAULT_USER_EMAIL) return;
  safeLocalStorageSet(
    chapterScopeFolderKey(userEmail),
    folderId,
    "chapter-scope-write",
    "chapters/folderScanScope",
  );
}
