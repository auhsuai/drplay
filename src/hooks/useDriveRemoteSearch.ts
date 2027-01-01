import { useEffect, useMemo, useRef, useState } from "react";
import { db } from "../db/db";
import { authHeaders, DRIVE_FILES_URL } from "../utils/driveFiles";
import { classifyDriveError, driveFetch } from "../utils/driveHttp";
import { captureError } from "../utils/errorLog";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { isTelegramAccountId } from "../utils/accountIds";
import {
  buildDriveSearchUrl,
  driveRowToSearchHit,
  parseDriveSearchResponse,
  DRIVE_SEARCH_REMOTE_LIMIT,
} from "../search/driveSearchQuery";
import { filterHitsToRootScope } from "../search/remoteScope";
import {
  hasStructuredFilterConditions,
  toFilterLanguage,
} from "../search/filterQuery";
import type { FilterLanguage } from "../search/filters";
import type { SearchHit } from "../search/searchEngine";

// Remote (Drive) half of hybrid search (S5): ONE debounced `files.list` per
// settled query, scope-proved against the configured roots, exposed together
// with an honest lifecycle status. Local search, the merge and the ordering all
// live elsewhere (useSearchWorker / S4 mergeSearchHits) — this hook never sorts
// and never filters by relevance.
//
// Docs behind the wire contract (query syntax, page size, quota) are cited in
// src/search/driveSearchQuery.ts; this module only owns WHEN to ask and how to
// survive the answer.

// Debounce before the request. Two reasons, both measured in Drive quota:
// - one settled query = one `files.list` = 100 quota units (limits guide), so
//   firing per keystroke would burn the per-user budget for nothing;
// - 500ms is longer than the local engine's 150ms, so the local list has
//   already painted before the remote page lands (no flicker while typing).
const REMOTE_SEARCH_DEBOUNCE_MS = 500;

// Below this, a server-side `name contains` search matches almost everything on
// the account and costs 100 units for a useless page.
const MIN_REMOTE_QUERY_LENGTH = 2;

// Identity separator: NUL never occurs in a query/folder id/email, so joining
// the identity parts stays unambiguous (same convention as useSearchWorker).
const IDENTITY_SEPARATOR = "\u0000";

const ERROR_SOURCE = "driveSearch";

/** Lifecycle of the remote half. `idle` = the gate is closed (no request). */
export type DriveSearchStatus = "idle" | "pending" | "success" | "error";

export interface UseDriveRemoteSearchOptions {
  token: string | null;
  /** Search mode sent by the UI. The remote half is GLOBAL-ONLY: recursive and
   * folder-only scopes are answered locally (0 Drive requests). */
  mode: "global" | "recursive" | "folder";
  rootIds: readonly string[];
  /** Account đang đăng nhập (dùng làm phần khoá mirror + cache). */
  account: string;
  /**
   * Optional folder-only result filter applied BEFORE the remote result cap,
   * so non-folder rows cannot consume folder slots. Additive: default false
   * keeps the main hybrid search (files + folders) unchanged.
   */
  foldersOnly?: boolean | undefined;
  /** App language for detecting structured filter syntax; defaults to "en". */
  filterLanguage?: FilterLanguage | undefined;
  /** Slice 2.3b source gate at Root Folders; defaults to enabled. */
  driveEnabled?: boolean | undefined;
}

export interface DriveRemoteSearchState {
  hits: SearchHit[];
  status: DriveSearchStatus;
  /** Hit Drive bị loại vì không chứng minh được root (unresolved+outOfScope). */
  hiddenCount: number;
  /** Drive báo còn trang / incompleteSearch. */
  incomplete: boolean;
}

// Only terminal outcomes are stored; `idle`/`pending` are derived at render from
// (identity, epoch). A stored answer is therefore structurally unable to be
// shown under a newer query, and a late response can never end the current
// request's pending state.
interface StoredRemoteResult {
  identity: string;
  epoch: number;
  hits: SearchHit[];
  hiddenCount: number;
  incomplete: boolean;
  status: "success" | "error";
}

// Shared, never-mutated empty list so the returned object keeps a STABLE `hits`
// reference between renders (a fresh [] on every render would invalidate the
// caller's merge memo every time).
const EMPTY_HITS: SearchHit[] = [];

const IDLE_STATE: DriveRemoteSearchState = {
  hits: EMPTY_HITS,
  status: "idle",
  hiddenCount: 0,
  incomplete: false,
};

const PENDING_STATE: DriveRemoteSearchState = {
  hits: EMPTY_HITS,
  status: "pending",
  hiddenCount: 0,
  incomplete: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Narrow an untrusted `parents` answer. A malformed/absent field is `undefined`
// ("could not read"), never []: an empty list is a PROOF of "no parent", and
// guessing it would silently widen what the scope walk is allowed to conclude.
function readParentsField(data: unknown): string[] | undefined {
  if (!isRecord(data)) return undefined;
  const parents = data.parents;
  if (!Array.isArray(parents)) return undefined;
  return parents.filter(
    (parent): parent is string =>
      typeof parent === "string" && parent.length > 0,
  );
}

// A caller abort (query/scope change, unmount) or a timeout is NOT an error the
// user needs to know about: the request was superseded, so it stays silent.
function isAbortLike(err: unknown): boolean {
  return (
    (err instanceof DOMException || err instanceof Error) &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

// Read the abort state through a function on purpose: TypeScript narrows a
// direct `signal.aborted` check to `false` for the rest of the closure, so a
// second (perfectly reachable) check after an await would be flagged as dead
// code — and would be a lie, since the signal can flip while awaiting.
function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isRemoteSearchEnabled(
  trimmedQuery: string,
  token: string | null,
  mode: "global" | "recursive" | "folder",
  rootIds: readonly string[],
  account: string,
  filterLanguage: FilterLanguage,
  driveEnabled: boolean,
): boolean {
  return (
    driveEnabled &&
    token !== null &&
    token !== "" &&
    // Drive server search only understands name tokens; any valid structured
    // filter condition disables it so unfiltered remote hits cannot leak in.
    !hasStructuredFilterConditions(trimmedQuery, filterLanguage) &&
    // GLOBAL ONLY: recursive and folder-only scopes are purely local, so the
    // remote half stays idle (no quota spent) for both of them.
    mode === "global" &&
    rootIds.length > 0 &&
    // No account, or the pre-hydration sentinel, means the mirror lookup below
    // CANNOT work: db.files is keyed by [userEmail+id], so a request under the
    // sentinel would miss every row, scope-reject every Drive hit ("N matches
    // hidden") and still spend 100 quota units per settled query. The store
    // hydrates the real email shortly after, and `account` is part of the
    // identity below — so the hook re-dispatches by itself once it is known.
    account !== "" &&
    account !== DEFAULT_USER_EMAIL &&
    // Telegram-active library has no Google Drive mirror to search/populate.
    !isTelegramAccountId(account) &&
    trimmedQuery.length >= MIN_REMOTE_QUERY_LENGTH
  );
}

// Ancestor-answer cache handed to filterHitsToRootScope, keyed by
// `${account}\u0000${id}`.
//
// Why a Map subclass instead of a plain Map: remoteScope keys its cache by the
// raw folder id (it deliberately knows nothing about accounts), so the account
// has to be added HERE. Switching account wipes the entries, and the prefix
// alone already makes two accounts unable to read each other's answer — the
// clear only frees memory.
class AccountScopedParentsCache extends Map<string, string[] | null> {
  private accountPrefix = "";

  setAccount(account: string): void {
    if (this.accountPrefix === account) return;
    this.accountPrefix = account;
    this.clear();
  }

  override get(id: string): string[] | null | undefined {
    return super.get(this.keyFor(id));
  }

  override set(id: string, value: string[] | null): this {
    super.set(this.keyFor(id), value);
    return this;
  }

  private keyFor(id: string): string {
    return `${this.accountPrefix}${IDENTITY_SEPARATOR}${id}`;
  }
}

/**
 * Debounced, scope-proved remote search over Drive.
 *
 * Returns [] + `idle` unless ALL of these hold: a token, mode "global", at
 * least one configured root, a known account (not empty and not the
 * pre-hydration sentinel), and a trimmed query of 2+ characters. Any identity
 * change (query/mode/roots/account) aborts the request in flight, hides the
 * previous hits in the same commit and reports `pending`.
 *
 * @param query the raw search box value (trimmed internally).
 * @param options token, mode, configured roots and the signed-in account.
 */
export function useDriveRemoteSearch(
  query: string,
  options: UseDriveRemoteSearchOptions,
): DriveRemoteSearchState {
  const {
    token,
    mode,
    rootIds,
    account,
    foldersOnly = false,
    driveEnabled = true,
  } = options;
  const filterLanguage = toFilterLanguage(options.filterLanguage);
  const trimmedQuery = query.trim();

  // Content-derived keys: a caller that rebuilds `rootIds` inline on every
  // render must not make this hook re-dispatch (which would burn quota).
  const rootsKey = useMemo(
    () => [...rootIds].sort().join(IDENTITY_SEPARATOR),
    [rootIds],
  );
  const postedRootIds = useMemo(
    () =>
      rootsKey === "" ? [] : rootsKey.split(IDENTITY_SEPARATOR).filter(Boolean),
    [rootsKey],
  );
  const identity = useMemo(
    () =>
      [
        trimmedQuery,
        mode,
        rootsKey,
        account,
        filterLanguage,
        String(driveEnabled),
      ].join(IDENTITY_SEPARATOR),
    [trimmedQuery, mode, rootsKey, account, filterLanguage, driveEnabled],
  );

  const [stored, setStored] = useState<StoredRemoteResult | null>(null);
  // Lifecycle = the identity being rendered plus a monotonic epoch that moves
  // every time that identity changes. Kept as STATE (not a ref) so the render
  // can compare it directly, React "adjusting state during render" pattern —
  // this is what hides the previous query's hits in the SAME commit, without an
  // effect lag and without a round trip.
  const [lifecycle, setLifecycle] = useState<{
    identity: string;
    epoch: number;
  }>({ identity: "", epoch: 0 });

  const isSameLifecycle = lifecycle.identity === identity;
  const epochForRender = isSameLifecycle
    ? lifecycle.epoch
    : lifecycle.epoch + 1;
  if (!isSameLifecycle) {
    setLifecycle({ identity, epoch: epochForRender });
  }

  const parentsCacheRef = useRef(new AccountScopedParentsCache());
  // Monotonic dispatch counter: a response is only committed when it still
  // answers the newest dispatch AND its signal was not aborted.
  const requestSeqRef = useRef(0);

  // Declared BEFORE the dispatch effect so the cache is bound to the account
  // before any request of this commit can use it.
  useEffect(() => {
    parentsCacheRef.current.setAccount(account);
  }, [account]);

  const enabled = isRemoteSearchEnabled(
    trimmedQuery,
    token,
    mode,
    rootIds,
    account,
    filterLanguage,
    driveEnabled,
  );

  useEffect(() => {
    // Every identity change supersedes whatever is in flight: bumping the
    // counter here (not inside the timer) is what makes a response that lands
    // during the debounce window unable to commit.
    requestSeqRef.current += 1;
    if (!enabled || token === null || token === "") return;
    const seq = requestSeqRef.current;
    const controller = new AbortController();
    const { signal } = controller;

    const commit = (
      next: Omit<StoredRemoteResult, "identity" | "epoch">,
    ): void => {
      if (isSignalAborted(signal) || seq !== requestSeqRef.current) return;
      setStored({ identity, epoch: epochForRender, ...next });
    };
    // A remote failure never blanks the list: it is reported through `status`
    // so the view can say "synced items only", and the local half stays as is.
    const fail = (message: string): void => {
      if (isSignalAborted(signal) || seq !== requestSeqRef.current) return;
      void captureError({ level: "warn", source: ERROR_SOURCE, message });
      setStored({
        identity,
        epoch: epochForRender,
        hits: EMPTY_HITS,
        hiddenCount: 0,
        incomplete: false,
        status: "error",
      });
    };

    const run = async (): Promise<void> => {
      // The pure request layer stays the single authority on "is this query
      // searchable"; the gate above already guarantees it is.
      const url = buildDriveSearchUrl(trimmedQuery);
      if (url === null) {
        commit({
          hits: EMPTY_HITS,
          hiddenCount: 0,
          incomplete: false,
          status: "success",
        });
        return;
      }

      let response: Response;
      try {
        // driveFetch, NOT fetch: retry/backoff on 429/5xx + per-attempt
        // timeout + caller-abort propagation. Only its status is logged.
        response = await driveFetch(url, {
          headers: authHeaders(token),
          signal,
        });
      } catch (err: unknown) {
        if (isSignalAborted(signal) || isAbortLike(err)) return;
        fail(`drive-search-failed: ${classifyDriveError(err)}`);
        return;
      }
      if (isSignalAborted(signal)) return;

      if (!response.ok) {
        // Status only: never the body, never the query (both are user data).
        fail(`drive-search-failed (status=${String(response.status)})`);
        return;
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        // A body we cannot read is a controlled failure, not a crash.
        fail("drive-search-failed: invalid-body");
        return;
      }
      if (isSignalAborted(signal)) return;

      const page = parseDriveSearchResponse(body);
      const candidates = page.rows
        .map(driveRowToSearchHit)
        .filter((hit): hit is SearchHit => hit !== null)
        .filter((hit) => !foldersOnly || hit.isFolder)
        .slice(0, DRIVE_SEARCH_REMOTE_LIMIT);

      const scoped = await filterHitsToRootScope(candidates, {
        rootIds: postedRootIds,
        lookups: {
          // Mirror first (free): the full sync stores every folder account-wide.
          getLocalParent: async (id: string): Promise<string | undefined> => {
            const row = await db.files.get([account, id]);
            return row?.parentId;
          },
          // Drive only for folders the mirror has never seen. A failed or
          // unreadable answer is `undefined` (the walk then decides the hit's
          // verdict), never a guess.
          fetchDriveParents: async (
            id: string,
          ): Promise<string[] | undefined> => {
            const parentsUrl = `${DRIVE_FILES_URL}/${encodeURIComponent(id)}?fields=parents&supportsAllDrives=true`;
            try {
              const parentsResponse = await driveFetch(parentsUrl, {
                headers: authHeaders(token),
                signal,
              });
              if (!parentsResponse.ok) return undefined;
              return readParentsField(await parentsResponse.json());
            } catch {
              return undefined;
            }
          },
        },
        driveParentsCache: parentsCacheRef.current,
      });

      commit({
        hits: scoped.inScope,
        // Both rejections stay counted: "could not prove the root" is still a
        // Drive match the user cannot see.
        hiddenCount: scoped.unresolved + scoped.outOfScope,
        incomplete: page.incompleteSearch || page.nextPageToken !== null,
        status: "success",
      });
    };

    const timer = setTimeout(() => {
      void run();
    }, REMOTE_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      // Cancelling is mandatory, not cosmetic: the request costs quota and its
      // answer belongs to a query the user already replaced.
      controller.abort();
    };
  }, [
    account,
    enabled,
    epochForRender,
    filterLanguage,
    foldersOnly,
    identity,
    postedRootIds,
    token,
    trimmedQuery,
  ]);

  if (!enabled) return IDLE_STATE;

  const exposed =
    stored !== null &&
    stored.identity === identity &&
    stored.epoch === epochForRender
      ? stored
      : null;

  if (exposed === null) return PENDING_STATE;

  return {
    hits: exposed.hits,
    status: exposed.status,
    hiddenCount: exposed.hiddenCount,
    incomplete: exposed.incomplete,
  };
}
