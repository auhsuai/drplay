import MiniSearch from "minisearch";
import type { SearchDoc } from "./types";

// ---- Root scoping (B1/B2) -------------------------------------------------
// Membership and subtree resolution run over the INDEXED docs (not the DB),
// so both the real worker and the inline executor share one implementation.

// Adjacency parent -> children, deduped via Set, self-parent edges dropped
// (direct cycles can never contribute a distinct child anyway).
export function buildParentToChildren(
  index: MiniSearch<SearchDoc>,
): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const doc of index.documentCount ? searchAllDocs(index) : []) {
    if (doc.parentId === doc.id) continue;
    const children = adjacency.get(doc.parentId);
    if (children) children.add(doc.id);
    else adjacency.set(doc.parentId, new Set([doc.id]));
  }
  return adjacency;
}

// MiniSearch exposes no public "all documents" API; wildcard search returns
// every doc with stored fields intact — good enough for one rebuild pass.
function searchAllDocs(index: MiniSearch<SearchDoc>): SearchDoc[] {
  const results = index.search(MiniSearch.wildcard) as Array<
    SearchResultLike & Record<string, unknown>
  >;
  const docs: SearchDoc[] = [];
  for (const result of results) {
    const doc: SearchDoc = {
      id: String(result.id),
      name: typeof result.name === "string" ? result.name : "",
      isFolder: result.isFolder === true,
      parentId: typeof result.parentId === "string" ? result.parentId : "",
      mimeType: typeof result.mimeType === "string" ? result.mimeType : "",
    };
    if (typeof result.size === "number") doc.size = result.size;
    if (typeof result.modifiedTime === "string")
      doc.modifiedTime = result.modifiedTime;
    docs.push(doc);
  }
  return docs;
}

export interface SearchResultLike {
  id: unknown;
  score: number;
}

// BFS from the configured roots over the adjacency map. A root id that does
// not exist as an INDEXED DOC is still a valid BFS seed when some doc names
// it as its parent (the Drive sentinel "root" is not a file row — My Drive's
// top-level items carry parentId="root" without any row id="root"); the BFS
// simply starts from its children. A root with neither a doc nor children is
// skipped silently. Overlap between roots dedupes through the visited set.
// Unreachable docs (orphans, cycles) never get visited — fail closed.
export function computeRootMembership(
  index: MiniSearch<SearchDoc>,
  parentToChildren: Map<string, Set<string>>,
  rootIds: string[],
): Set<string> {
  const docsById = docsByIdFromIndex(index);
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const rootId of rootIds) {
    if (visited.has(rootId)) continue;
    if (docsById.has(rootId)) {
      visited.add(rootId);
      queue.push(rootId);
      continue;
    }
    // Sentinel-style root: not a doc itself, but its direct children
    // (parentId === rootId) are the BFS frontier.
    const children = parentToChildren.get(rootId);
    if (!children) continue;
    visited.add(rootId);
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    const children = parentToChildren.get(current);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
    }
  }
  return visited;
}

// BFS from ONE folder: its full descendant set, itself included (callers that
// must exclude the folder delete its id from the returned set).
export function computeSubtreeIds(
  parentToChildren: Map<string, Set<string>>,
  folderId: string,
): Set<string> {
  const visited = new Set<string>();
  const queue = [folderId];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    if (visited.has(current)) continue;
    visited.add(current);
    const children = parentToChildren.get(current);
    if (!children) continue;
    for (const child of children) {
      if (!visited.has(child)) queue.push(child);
    }
  }
  return visited;
}

function docsByIdFromIndex(
  index: MiniSearch<SearchDoc>,
): Map<string, SearchDoc> {
  const docs = new Map<string, SearchDoc>();
  for (const doc of searchAllDocs(index)) {
    docs.set(doc.id, doc);
  }
  return docs;
}
