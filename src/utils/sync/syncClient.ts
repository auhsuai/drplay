/**
 * HTTP client for the R2 sync Worker (`sync-worker/`, routes documented in
 * `sync-worker/src/index.ts`).
 *
 * The client never names an R2 key: it picks a route and the Worker derives the
 * key from the verified Google identity. What this module owns is the WIRE
 * CONTRACT the Worker already implements:
 *
 *  - `ETag` on every 200 (`quoteEtag` in `sync-worker/src/http.ts`), so the bare
 *    value must be stripped of the optional `W/` prefix and the quotes before it
 *    is stored or sent back.
 *  - `If-None-Match` on GET → 304 with an empty body ("unchanged").
 *  - `If-Match` / `If-None-Match: *` on PUT → 412 when a concurrent writer won
 *    (`precondition-failed`), which is what drives the CAS retry loop.
 *  - 404 = "this document does not exist yet", not an error; 401/403 =
 *    unauthorized; 413 = payload over the 5 MB limit; 5xx = retry later.
 *  - `DELETE /v1/all` removes the caller's three documents (`{ ok, deleted }`).
 *
 * ── `keepalive` ────────────────────────────────────────────────────────────
 * `keepalive: true` tells the browser not to abort the request when the page is
 * unloaded ("the browser will not abort the associated request if the page that
 * initiated it is unloaded before the request is complete",
 * https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive) — it
 * only has that meaning during unload, so it is used exclusively by the
 * "app is closing" cycle. The same MDN page documents its cost: the body is
 * limited to 64 KiB, and the Fetch standard turns an over-quota keepalive
 * request into a network error (fetch rejects) — which is why the engine
 * refuses a large document BEFORE calling this client, see
 * `KEEPALIVE_MAX_BYTES` in `./engine`.
 *
 * NOTHING here throws for a network/HTTP failure: every path resolves to a
 * result object. Failures are logged through `captureError` with the KIND and
 * the reason only — never the token, the account, the document, or the URL.
 */

import { captureError } from "../errorLog";

/** The three documents the Worker exposes (see `sync-worker/src/keys.ts`). */
export type SyncDocKind = "settings" | "history-watch" | "history-collections";

export type SyncFailureReason =
  | "not-configured"
  | "unauthorized"
  | "network"
  | "too-large"
  | "server"
  | "bad-response";

export type SyncGetResult<T> =
  | { status: "ok"; data: T; etag: string }
  /** HTTP 404: this account has no such document yet (a first run). */
  | { status: "missing" }
  /** HTTP 304: the caller keeps its local copy and parses nothing. */
  | { status: "unchanged" }
  | { status: "failure"; reason: SyncFailureReason };

export type SyncPutResult =
  | { status: "ok"; etag: string }
  /** HTTP 412: another writer won the precondition. */
  | { status: "conflict" }
  | { status: "failure"; reason: SyncFailureReason };

/** Result of `deleteAllDocs`: there is nothing to report but success/failure. */
export type SyncDeleteResult =
  { ok: true } | { ok: false; reason: SyncFailureReason };

/**
 * Options shared by every request.
 *
 * `keepalive` is for the unload path only (see the module header): it asks the
 * browser to finish the request after the page is gone, at the cost of a 64 KiB
 * body cap.
 */
export interface SyncRequestOptions {
  keepalive?: boolean;
}

/**
 * Worker base URL, no trailing slash.
 *
 * Deployed per `docs/sync-worker-deploy.md`. While it is empty every call
 * short-circuits with `not-configured` and NO request is attempted.
 */
export const SYNC_WORKER_URL =
  "https://drplay-sync.nguyentanan-tech.workers.dev";

/** Per-request deadline. A stalled Worker must never hang the sync loop. */
export const SYNC_REQUEST_TIMEOUT_MS = 15_000;

/** Compare-and-swap attempt budget: get → merge → put, repeated on 412. */
export const SYNC_CAS_MAX_ATTEMPTS = 3;

const SOURCE = "sync/syncClient";

/**
 * Runtime copy of `SYNC_WORKER_URL`.
 *
 * It exists only so the unit tests can exercise the HTTP paths before the real
 * URL is known: `SYNC_WORKER_URL` is a deploy-time constant, so a test cannot
 * point it anywhere. Production code never calls the setter.
 */
let activeWorkerUrl: string = SYNC_WORKER_URL;

/** Test-only: point the client at a fake Worker origin (`""` resets it). */
export function __setSyncWorkerUrlForTests(url: string): void {
  activeWorkerUrl = url;
}

/**
 * True when a Worker origin is configured, i.e. a request would actually be
 * attempted.
 *
 * The engine needs this to answer `not-configured` for the WHOLE cycle: asking
 * each part separately would run three no-op reads and report three partial
 * failures for what is one missing deploy-time constant. It reads the runtime
 * copy (not `SYNC_WORKER_URL`) so a test can exercise the configured path.
 */
export function isSyncWorkerConfigured(): boolean {
  return activeWorkerUrl !== "";
}

type RequestOperation = "get" | "put" | "delete";

/**
 * The "document" a log line names. `"all"` is the only route that is not one of
 * the three documents: it deletes them in one call, so its failures have their
 * own label instead of borrowing a document's.
 */
type LoggedKind = SyncDocKind | "all";

type FetchOutcome =
  { ok: true; response: Response } | { ok: false; reason: SyncFailureReason };

type JsonBody<T> = { ok: true; data: T } | { ok: false };

/** Strip the optional weak prefix and the quotes from an ETag header value. */
function stripEtag(raw: string): string {
  let value = raw.trim();
  if (value.toLowerCase().startsWith("w/")) value = value.slice(2).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

/** The quoted form a conditional header expects, idempotent on a bare value. */
function quoteEtag(bare: string): string {
  return `"${stripEtag(bare)}"`;
}

/** A usable ETag from a response header, or `null` when absent/empty. */
function readEtagHeader(response: Response): string | null {
  const raw = response.headers.get("ETag");
  if (raw === null) return null;
  const etag = stripEtag(raw);
  return etag === "" ? null : etag;
}

/** Route for a document kind. The token is never part of a URL. */
function docUrl(kind: SyncDocKind, base: string): string {
  const root = base.replace(/\/+$/, "");
  if (kind === "settings") return `${root}/v1/settings`;
  const part = kind === "history-watch" ? "watch" : "collections";
  return `${root}/v1/history?part=${part}`;
}

/** Route that deletes this account's three documents (sync-worker `ALL_PATH`). */
function allDocsUrl(base: string): string {
  return `${base.replace(/\/+$/, "")}/v1/all`;
}

/**
 * A transient/terminal server state, or `null` for a status the caller
 * interprets itself (200/304/404/412).
 */
function mapHttpFailure(status: number): SyncFailureReason | null {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 413) return "too-large";
  if (status >= 500 && status <= 599) return "server";
  return null;
}

/**
 * Log level per reason: a server/network hiccup is expected and retried, while
 * a too-large payload or an unparsable document is a contract violation.
 */
function levelFor(reason: SyncFailureReason): "warn" | "error" {
  return reason === "too-large" || reason === "bad-response" ? "error" : "warn";
}

/**
 * Log a failure. The message carries the document KIND and the reason only: no
 * token, no account, no URL, no payload.
 */
async function logFailure(
  kind: LoggedKind,
  operation: RequestOperation,
  reason: SyncFailureReason,
): Promise<void> {
  await captureError({
    level: levelFor(reason),
    source: SOURCE,
    message: `sync-${operation}-failed: kind=${kind} reason=${reason}`,
  });
}

/** Parse a response body as JSON, classified instead of thrown. */
async function readJsonBody<T>(response: Response): Promise<JsonBody<T>> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false };
  }
  try {
    // Only JSON VALIDITY is guaranteed here; shape validation belongs to
    // `./syncDocs`' parse* functions, which is why the cast is unchecked.
    const parsed: unknown = JSON.parse(text);
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false };
  }
}

/** The `{ etag }` a successful PUT carries in its body (Worker sends both). */
async function readBodyEtag(response: Response): Promise<string | null> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "etag" in parsed &&
      typeof parsed.etag === "string"
    ) {
      const etag = stripEtag(parsed.etag);
      return etag === "" ? null : etag;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * One bounded request.
 *
 * The deadline owns an `AbortController` (not `AbortSignal.timeout`, which
 * cannot be cancelled early) so the timer is always cleared in `finally`: a
 * resolved request must not keep a 15 s timer alive. An abort and a transport
 * error are both classified as `network` — the caller retries later either way.
 *
 * `keepalive` is added to `init` ONLY when requested: a default request must
 * stay byte-identical for the browser, and `keepalive: true` would subject the
 * request to the 64 KiB cap for no reason.
 */
async function sendRequest(
  kind: LoggedKind,
  operation: RequestOperation,
  url: string,
  init: RequestInit,
  keepalive = false,
): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
    controller.abort();
  }, SYNC_REQUEST_TIMEOUT_MS);
  try {
    const requestInit: RequestInit = keepalive
      ? { ...init, keepalive: true }
      : init;
    const response = await fetch(url, {
      ...requestInit,
      signal: controller.signal,
    });
    return { ok: true, response };
  } catch {
    await logFailure(kind, operation, "network");
    return { ok: false, reason: "network" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read one document.
 *
 * `options.etag` is the LAST known ETag: sending it lets an unchanged document
 * come back as `304` with an empty body, so the caller keeps its local copy and
 * parses nothing.
 */
export async function getDoc<T>(
  kind: SyncDocKind,
  token: string,
  options?: { etag?: string; keepalive?: boolean },
): Promise<SyncGetResult<T>> {
  if (activeWorkerUrl === "") {
    await logFailure(kind, "get", "not-configured");
    return { status: "failure", reason: "not-configured" };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    // Revalidate every time: a cached 200 would hide the other device's write.
    // `Cache-Control` is NOT CORS-safelisted (same for `Authorization`,
    // `If-Match`, `If-None-Match` below), so it must also be listed in the
    // Worker's `PREFLIGHT_ALLOW_HEADERS` (`sync-worker/src/http.ts`). A new
    // header added here needs the Worker changed in the same commit, otherwise
    // the browser fails the preflight and every sync request dies.
    "Cache-Control": "no-cache",
  };
  if (options?.etag !== undefined) {
    headers["If-None-Match"] = quoteEtag(options.etag);
  }

  const outcome = await sendRequest(
    kind,
    "get",
    docUrl(kind, activeWorkerUrl),
    {
      method: "GET",
      headers,
    },
    options?.keepalive === true,
  );
  if (!outcome.ok) return { status: "failure", reason: outcome.reason };

  const { response } = outcome;
  if (response.status === 200) {
    const etag = readEtagHeader(response);
    if (etag === null) {
      await logFailure(kind, "get", "bad-response");
      return { status: "failure", reason: "bad-response" };
    }
    const body = await readJsonBody<T>(response);
    if (!body.ok) {
      await logFailure(kind, "get", "bad-response");
      return { status: "failure", reason: "bad-response" };
    }
    return { status: "ok", data: body.data, etag };
  }
  if (response.status === 304) return { status: "unchanged" };
  if (response.status === 404) return { status: "missing" };

  const reason = mapHttpFailure(response.status) ?? "bad-response";
  await logFailure(kind, "get", reason);
  return { status: "failure", reason };
}

/**
 * Write one document under an optional precondition.
 *
 * - `{ create: true }` → `If-None-Match: *` (only if it does not exist yet)
 * - `{ etag }`         → `If-Match: "<etag>"` (only if nobody else wrote)
 * - `null`             → no condition (last writer wins)
 *
 * `412` is not a failure: it means another writer got there first, which only
 * `putDocWithCas` can resolve.
 *
 * `options.keepalive` forwards the unload flag to the request (see the module
 * header); the engine refuses to hand this function a body the cap would reject.
 */
// The `<T>` is part of the documented client contract (it mirrors `getDoc` and
// lets a caller pin the body type at the call site), so it stays even though the
// rule is right that a body-only type parameter adds no checking by itself.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export async function putDoc<T>(
  kind: SyncDocKind,
  body: T,
  token: string,
  condition: { etag: string } | { create: true } | null,
  options?: SyncRequestOptions,
): Promise<SyncPutResult> {
  if (activeWorkerUrl === "") {
    await logFailure(kind, "put", "not-configured");
    return { status: "failure", reason: "not-configured" };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "Cache-Control": "no-cache",
  };
  if (condition !== null) {
    if ("create" in condition) headers["If-None-Match"] = "*";
    else headers["If-Match"] = quoteEtag(condition.etag);
  }

  let payload: string;
  try {
    // A circular/BigInt body is a caller bug, but it must not escape this
    // function as a throw: every path here resolves to a result object.
    payload = JSON.stringify(body);
  } catch {
    await logFailure(kind, "put", "bad-response");
    return { status: "failure", reason: "bad-response" };
  }

  const outcome = await sendRequest(
    kind,
    "put",
    docUrl(kind, activeWorkerUrl),
    {
      method: "PUT",
      headers,
      body: payload,
    },
    options?.keepalive === true,
  );
  if (!outcome.ok) return { status: "failure", reason: outcome.reason };

  const { response } = outcome;
  if (response.status === 200) {
    const headerEtag = readEtagHeader(response);
    if (headerEtag !== null) return { status: "ok", etag: headerEtag };
    // The Worker returns the ETag in the body too; a proxy that drops the
    // header must not turn a successful write into a lost revision.
    const bodyEtag = await readBodyEtag(response);
    if (bodyEtag !== null) return { status: "ok", etag: bodyEtag };
    await logFailure(kind, "put", "bad-response");
    return { status: "failure", reason: "bad-response" };
  }
  if (response.status === 412) return { status: "conflict" };

  const reason = mapHttpFailure(response.status) ?? "bad-response";
  await logFailure(kind, "put", reason);
  return { status: "failure", reason };
}

/**
 * Read → merge → conditional write, retried while another device wins the race.
 *
 * `merge` receives the remote document (`null` when the Worker reported 404) and
 * returns the document to publish, or `null` to publish NOTHING (the caller has
 * nothing to say — `{ status: "unchanged" }`). Keeping that decision inside the
 * callback is what makes a converged pair a no-op instead of a pointless write.
 *
 * The read never sends `If-None-Match`: a 304 would leave the merge with no
 * document to look at.
 *
 * @returns `ok` once the Worker accepted the write, `conflict` when every
 * attempt lost the race, or the first failure encountered.
 */
export async function putDocWithCas<T>(
  kind: SyncDocKind,
  token: string,
  merge: (remote: T | null) => T | null,
  options?: SyncRequestOptions,
): Promise<SyncPutResult | { status: "unchanged" }> {
  for (let attempt = 0; attempt < SYNC_CAS_MAX_ATTEMPTS; attempt++) {
    const read = await getDoc<T>(
      kind,
      token,
      options?.keepalive === true ? { keepalive: true } : undefined,
    );
    if (read.status === "failure") {
      return { status: "failure", reason: read.reason };
    }
    // Unreachable by construction (no If-None-Match is sent), but a 304 must
    // never be mistaken for "empty remote" and overwrite the document.
    if (read.status === "unchanged") {
      await logFailure(kind, "get", "bad-response");
      return { status: "failure", reason: "bad-response" };
    }

    const remote = read.status === "ok" ? read.data : null;
    const merged = merge(remote);
    if (merged === null) return { status: "unchanged" };

    const written =
      read.status === "ok"
        ? await putDoc(kind, merged, token, { etag: read.etag }, options)
        : await putDoc(kind, merged, token, { create: true }, options);
    if (written.status !== "conflict") return written;
  }

  // Every attempt lost the race: the caller decides when to try again.
  await captureError({
    level: "warn",
    source: SOURCE,
    message: `sync-put-cas-exhausted: kind=${kind} attempts=${String(SYNC_CAS_MAX_ATTEMPTS)}`,
  });
  return { status: "conflict" };
}

/**
 * Delete this account's three documents from the Worker (`DELETE /v1/all`).
 *
 * This is the cloud half of "delete my synced data" and nothing more: it never
 * touches the local database, the local settings or the bookkeeping keys. The
 * caller decides what to do with the local copy — clearing it on the user's
 * behalf is a separate, explicit action.
 *
 * The ETag cache and the last-run status are deliberately left alone too: they
 * describe what THIS machine holds, and the next cycle re-reads the cloud
 * anyway (a 404 is `missing`, not a failure).
 */
export async function deleteAllDocs(
  token: string,
  options?: SyncRequestOptions,
): Promise<SyncDeleteResult> {
  if (activeWorkerUrl === "") {
    await logFailure("all", "delete", "not-configured");
    return { ok: false, reason: "not-configured" };
  }

  const outcome = await sendRequest(
    "all",
    "delete",
    allDocsUrl(activeWorkerUrl),
    {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        // A cached 200 would claim a deletion that never reached R2.
        "Cache-Control": "no-cache",
      },
    },
    options?.keepalive === true,
  );
  if (!outcome.ok) return { ok: false, reason: outcome.reason };

  const { response } = outcome;
  // The Worker answers `{ ok: true, deleted: n }`; the count is not needed, and
  // reading the body would only add a way for a proxy to fail this call.
  if (response.status === 200) return { ok: true };

  const reason = mapHttpFailure(response.status) ?? "bad-response";
  await logFailure("all", "delete", reason);
  return { ok: false, reason };
}
