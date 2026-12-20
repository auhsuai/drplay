import type { RootSource } from "../../utils/rootFolders";

export const FOLDER_MODULE = "FolderSelection";
export const SEARCH_DEBOUNCE_MS = 300;

// Classify a Drive fetch error for observability. Returns name + message only.
export function classifyFolderError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

// Race guard: cancelFolderFetch() aborts the controller from OUTSIDE this
// function while an await is in flight, so signal.aborted is genuinely
// reachable here even though typescript-eslint's flow analysis narrows a
// freshly-created controller's signal to "never aborted". The indirection
// keeps the check opaque to that narrowing.
export function isAborted(controller: AbortController): boolean {
  return controller.signal.aborted;
}

export interface FolderItem {
  id: string;
  name: string;
  /**
   * Real direct parent id. Absent ONLY on direct listing rows (known direct
   * children of the current folder). Search results carry it (possibly "")
   * so navigation can rebuild their true ancestry instead of blind-appending
   * the currently open folder as parent.
   */
  parentId?: string | undefined;
  /** Source attribution when the search hit carries one. */
  sourceKind?: RootSource | undefined;
}
