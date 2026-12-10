import type { SearchHit } from "./searchEngine";

// Scope proof for the remote (Drive) half of hybrid search (S3).
//
// Local search is already scoped to the configured root folders and fails
// closed (see computeRootMembership in ./searchEngine). Remote search must obey
// the SAME rule, but a Drive search row only carries `parents[0]` and no "which
// root do I belong to" flag — so a hit may only surface when its ancestor chain
// provably touches a configured root.
//
// Why the chain has to be walked by hand: the Drive API has no recursive
// descendant query.
//   developers.google.com/workspace/drive/api/guides/search-files
//   → "The Drive API doesn't provide a query operator or parameter to
//      recursively search descendant subfolder trees in a single API call."
// The per-folder parent read is files.get with the `fields` system parameter:
//   developers.google.com/workspace/drive/api/reference/rest/v3/files/get
//   → GET /drive/v3/files/{fileId}; the `fields` parameter applies to any
//      `files` method, so `?fields=parents` returns the File's parent list only
//      (the same call src/utils/driveFiles.ts getFileParents already makes).
//
// Most chains resolve offline: the local mirror (db.files) holds every folder
// account-wide after a full sync, because the ingest query includes
// `mimeType='application/vnd.google-apps.folder'`. Only folders the mirror has
// never seen cost a Drive round trip, which is why Drive lookups get a hard
// per-call budget and a shared cache.
//
// This module deliberately does NOT import `db`: the account, Dexie and token
// live in the caller (S5's hook), which injects `lookups`. That keeps every
// rule here testable with plain fakes and free of network in tests.

/** Data sources for the ancestor walk, injected by the caller (account-aware). */
export interface RemoteScopeLookups {
  /** Mirror row lookup for the current account. undefined = not in the mirror. */
  getLocalParent: (id: string) => Promise<string | undefined>;
  /** Drive parents lookup for a folder the mirror does not know. `undefined` = could not look it up (unresolved, nothing proven); `[]` = the folder is a root (proven outside every root). */
  fetchDriveParents?: (id: string) => Promise<string[] | undefined>;
}

export interface RemoteScopeOptions {
  rootIds: readonly string[];
  lookups: RemoteScopeLookups;
  /** Hard budget for fetchDriveParents in ONE call. Default 20. */
  driveLookupBudget?: number;
  /** Hard cap on ancestor steps per hit. Default 20. */
  maxDepth?: number;
  /**
   * Drive-parents cache owned by the CALLER (it outlives a single query).
   * Key = folder id, value = the answered parent list, or `null` for "asked and
   * failed, do not ask again in this session". Defaults to a cache private to
   * this call. Writing to it is the documented contract, not a mutation of the
   * options' semantics.
   */
  driveParentsCache?: Map<string, string[] | null>;
}

export interface RemoteScopeResult {
  inScope: SearchHit[];
  /** Rejected: the ancestor chain could not be proven (no mirror row + no budget/too deep/cycle). */
  unresolved: number;
  /** Rejected: the chain WAS proven, but it ends outside every configured root. */
  outOfScope: number;
}

// Bounded on purpose: a search keystroke must never fan out into an unbounded
// number of Drive reads, and no real Drive tree is hundreds of levels deep.
const DEFAULT_DRIVE_LOOKUP_BUDGET = 20;
const DEFAULT_MAX_DEPTH = 20;

// Three outcomes, kept distinct because "could not prove" and "proved to be
// outside" are different facts for the UI's honest hidden-count.
type Verdict = "inScope" | "unresolved" | "outOfScope";

// Result of one parent step. "terminal" is a PROVEN end of the chain (Drive
// answered with no parent at all), not a failure — that is what makes
// outOfScope provable instead of guessed.
type ParentStep =
  { kind: "parent"; id: string } | { kind: "terminal" } | { kind: "unknown" };

interface WalkContext {
  rootIds: ReadonlySet<string>;
  lookups: RemoteScopeLookups;
  cache: Map<string, string[] | null>;
  /** Mutable remaining budget shared by the whole call. */
  budget: { remaining: number };
  maxDepth: number;
}

/** Runtime narrowing of an id coming from untrusted wire/stored data. */
function asNonEmptyId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Narrow an untrusted `parents` answer. A successful empty array stays empty:
// it is the "no parent at all" proof that yields outOfScope.
function toParentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (parent): parent is string =>
      typeof parent === "string" && parent.length > 0,
  );
}

// Non-negative integer options: a NaN/negative budget would silently mean
// "unlimited" (NaN comparisons are always false), which is the one thing these
// guards exist to prevent.
function toCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * One Drive step: cache first (a warm cache costs no budget), then the injected
 * fetch. A throw is a lookup that could not answer — modelled as "unknown" and
 * therefore `unresolved`, which is a documented outcome, not a swallowed error.
 * Nothing is logged on purpose: the ids are user data (file/folder names are
 * not involved, but ids are still user-identifying in logs).
 */
async function readDriveStep(
  id: string,
  ctx: WalkContext,
): Promise<ParentStep> {
  const { cache } = ctx;
  // `undefined` can only mean "not cached" — a failed lookup is stored as null,
  // so Map.get's own sentinel cannot collide with a stored value.
  const cached = cache.get(id);
  if (cached === null) return { kind: "unknown" };
  if (cached !== undefined) {
    const first = cached[0];
    return first === undefined
      ? { kind: "terminal" }
      : { kind: "parent", id: first };
  }

  const fetchDriveParents = ctx.lookups.fetchDriveParents;
  if (fetchDriveParents === undefined) return { kind: "unknown" };
  if (ctx.budget.remaining <= 0) return { kind: "unknown" };
  ctx.budget.remaining -= 1;

  try {
    const raw: unknown = await fetchDriveParents(id);
    // The caller's contract (S5's hook): a non-array answer — `undefined` for any
    // failure (403, network, abort/JSON error), or a malformed body — means "could
    // not look it up". That proves NOTHING about the folder, so it must never be
    // cached as an empty parent list and must never be read as outOfScope.
    if (!Array.isArray(raw)) {
      cache.set(id, null);
      return { kind: "unknown" };
    }
    const parents = toParentIds(raw);
    // `parents[0]` is the repo's canonical parent rule (db/fileRows.ts
    // canonicalParent); the rest of the list is only kept for the cache.
    const first = parents[0];
    if (first === undefined) {
      if (raw.length === 0) {
        // A REAL empty array is the proof: Drive answered, and the folder has no
        // parent at all. Cache it as an empty list (NOT null — null means the
        // lookup failed) so a repeat query does not pay for the same answer.
        cache.set(id, []);
        return { kind: "terminal" };
      }
      // Entries existed but none was a usable id: a malformed answer, not a proof.
      cache.set(id, null);
      return { kind: "unknown" };
    }
    cache.set(id, parents);
    return { kind: "parent", id: first };
  } catch {
    // Failed lookup: cache null so this session does not retry it, and report
    // "unknown" so the hit is dropped fail-closed (the batch keeps going).
    cache.set(id, null);
    return { kind: "unknown" };
  }
}

/**
 * One ancestor step for `id`: mirror first (free, no network), Drive only when
 * the mirror has nothing. A throwing mirror read is an answered-but-unusable
 * lookup, so it is `unknown` (unresolved) rather than a batch-wide rejection.
 */
async function readParentStep(
  id: string,
  ctx: WalkContext,
): Promise<ParentStep> {
  try {
    const local: unknown = await ctx.lookups.getLocalParent(id);
    const parent = asNonEmptyId(local);
    // An upside-down row (id pointing at itself) proves nothing.
    if (parent !== undefined && parent !== id) {
      return { kind: "parent", id: parent };
    }
    if (parent !== undefined) return { kind: "unknown" };
  } catch {
    // Mirror read failed: no parent is known, so the chain stays unproven. This
    // is the modelled `unresolved` outcome (fail closed), not a swallowed error
    // — the caller still gets a result and the count of dropped hits.
    return { kind: "unknown" };
  }
  return readDriveStep(id, ctx);
}

/**
 * Decide one hit's scope.
 *
 * A hit whose own id is a configured root is in scope by definition (the local
 * engine seeds the roots themselves); otherwise walk from the hit's parentId
 * toward a configured root.
 *
 * The chain is the only remaining proof: reaching a root at ANY step is enough
 * (a configured root does not need a mirror row — the Drive "root" sentinel and
 * a plain folder root behave the same), a proven terminal ends out-of-scope,
 * and every "cannot tell" case (empty id, cycle, self-loop, depth, budget,
 * failed lookup) is unresolved.
 */
async function walkToRoot(hit: SearchHit, ctx: WalkContext): Promise<Verdict> {
  // A configured root is itself part of the library (computeRootMembership seeds
  // the roots into the visited set), so a hit whose OWN id is a root needs no
  // ancestor proof.
  if (ctx.rootIds.has(hit.id)) return "inScope";

  const start = asNonEmptyId(hit.parentId);
  if (start === undefined) return "unresolved";
  if (ctx.rootIds.has(start)) return "inScope";

  const visited = new Set<string>();
  let current: string = start;
  let depth = 0;

  while (depth < ctx.maxDepth) {
    if (visited.has(current)) return "unresolved";
    visited.add(current);
    depth += 1;

    const step = await readParentStep(current, ctx);
    if (step.kind === "unknown") return "unresolved";
    if (step.kind === "terminal") return "outOfScope";
    // A visited parent means a cycle (including a self-parent edge).
    if (step.id === current || visited.has(step.id)) return "unresolved";
    if (ctx.rootIds.has(step.id)) return "inScope";
    current = step.id;
  }

  // Still walking after maxDepth steps: the chain is longer than we are willing
  // to pay for, so it stays unproven (fail closed).
  return "unresolved";
}

/**
 * Keep only the remote hits whose ancestor chain provably reaches one of the
 * configured roots.
 *
 * Fails closed exactly like the local engine: no roots → nothing is in scope.
 * Hits are returned in INPUT order (S4's merge depends on it: local relevance
 * order first, Drive order after), and neither `hits` nor `options` is mutated.
 * Lookups are awaited sequentially so the budget and the shared cache are
 * deterministic for a given input.
 */
export async function filterHitsToRootScope(
  hits: readonly SearchHit[],
  options: RemoteScopeOptions,
): Promise<RemoteScopeResult> {
  const rootIds: ReadonlySet<string> = new Set(options.rootIds);
  const inScope: SearchHit[] = [];

  // No configured root means no proof is possible. This mirrors
  // computeRootMembership's empty-seed behaviour instead of widening scope.
  if (rootIds.size === 0) {
    return { inScope, unresolved: hits.length, outOfScope: 0 };
  }

  const ctx: WalkContext = {
    rootIds,
    lookups: options.lookups,
    cache: options.driveParentsCache ?? new Map<string, string[] | null>(),
    budget: {
      remaining: toCount(
        options.driveLookupBudget,
        DEFAULT_DRIVE_LOOKUP_BUDGET,
      ),
    },
    maxDepth: toCount(options.maxDepth, DEFAULT_MAX_DEPTH),
  };

  let unresolved = 0;
  let outOfScope = 0;
  for (const hit of hits) {
    const verdict = await walkToRoot(hit, ctx);
    if (verdict === "inScope") inScope.push(hit);
    else if (verdict === "outOfScope") outOfScope += 1;
    else unresolved += 1;
  }

  return { inScope, unresolved, outOfScope };
}
