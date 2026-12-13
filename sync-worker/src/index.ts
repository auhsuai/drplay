/**
 * drplay sync Worker: the only component that holds R2 access.
 *
 * Routes (three paths; methods GET, PUT, DELETE; everything else 404):
 *   GET|PUT    /v1/settings
 *   GET|PUT    /v1/history?part=watch|collections   (missing part => watch)
 *   DELETE     /v1/all
 *
 * (Preflight `OPTIONS` is answered for all three paths, but it is not part of
 * the route contract: it never reaches the bucket or the token verifier.)
 *
 * The client never sends an R2 key: keys are derived here from the verified
 * Google identity, so a request can only ever touch `users/<hash>/`.
 *
 * `handleRequest(request, env, deps)` is exported for unit tests; the default
 * export is a thin wrapper that injects the real `fetch`.
 */

import { parseBearerToken, verifyGoogleToken } from "./auth";
import {
  JSON_CONTENT_TYPE,
  NO_STORE,
  PREFLIGHT_ALLOW_HEADERS,
  PREFLIGHT_ALLOW_METHODS,
  PREFLIGHT_MAX_AGE,
  SIZE_LIMIT_BYTES,
  corsHeaders,
  etagHeaderMatches,
  isOriginAllowed,
  jsonResponse,
  quoteEtag,
  unquoteEtag,
} from "./http";
import {
  DOC_KINDS,
  historyDocKind,
  resolveDocKey,
  resolveHistoryPart,
} from "./keys";
import type {
  Env,
  FetchLike,
  R2BucketLike,
  R2ConditionalLike,
  R2ObjectBodyLike,
  R2ObjectMetaLike,
  R2PutOptionsLike,
} from "./types";

const SETTINGS_PATH = "/v1/settings";
const HISTORY_PATH = "/v1/history";
const ALL_PATH = "/v1/all";

const ALLOWED_METHODS_BY_PATH: Record<string, readonly string[]> = {
  [SETTINGS_PATH]: ["GET", "PUT", "OPTIONS"],
  [HISTORY_PATH]: ["GET", "PUT", "OPTIONS"],
  [ALL_PATH]: ["DELETE", "OPTIONS"],
};

const ROUTE_PATHS = new Set(Object.keys(ALLOWED_METHODS_BY_PATH));

export interface SyncWorkerDeps {
  /** Injected so the Google verifier can be faked in tests. */
  fetchImpl: FetchLike;
}

const defaultDeps: SyncWorkerDeps = {
  fetchImpl: (url, init) => fetch(url, init),
};

function logWorkerEvent(event: string, details: Record<string, string>): void {
  // Never log tokens, emails, subs or hashes: only the event + route.
  console.warn(`[sync-worker] ${event}`, details);
}

function requestPath(request: Request): string {
  return new URL(request.url).pathname;
}

function preflightResponse(
  origin: string | null,
  env: Env,
  cors: Record<string, string>,
): Response {
  if (origin !== null && !isOriginAllowed(origin, env)) {
    return new Response(null, {
      status: 403,
      headers: { "Cache-Control": NO_STORE },
    });
  }
  return new Response(null, {
    status: 204,
    headers: {
      ...cors,
      "Access-Control-Allow-Methods": PREFLIGHT_ALLOW_METHODS,
      "Access-Control-Allow-Headers": PREFLIGHT_ALLOW_HEADERS,
      "Access-Control-Max-Age": PREFLIGHT_MAX_AGE,
      "Cache-Control": NO_STORE,
    },
  });
}

async function readDocument(
  bucket: R2BucketLike,
  key: string,
  request: Request,
  cors: Record<string, string>,
): Promise<Response> {
  let object: R2ObjectBodyLike | null;
  try {
    object = await bucket.get(key);
  } catch {
    logWorkerEvent("storage-error", {
      operation: "get",
      path: requestPath(request),
    });
    return jsonResponse({ error: "storage-error" }, 500, cors);
  }

  if (object === null) {
    return jsonResponse({ error: "not-found" }, 404, cors);
  }

  const etag = quoteEtag(object.etag);
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null && etagHeaderMatches(ifNoneMatch, object.etag)) {
    return new Response(null, {
      status: 304,
      headers: { ...cors, ETag: etag, "Cache-Control": NO_STORE },
    });
  }

  let bytes: ArrayBuffer;
  try {
    bytes =
      object.body === null
        ? new ArrayBuffer(0)
        : await new Response(object.body).arrayBuffer();
  } catch {
    logWorkerEvent("storage-error", {
      operation: "read",
      path: requestPath(request),
    });
    return jsonResponse({ error: "storage-error" }, 500, cors);
  }

  // Return the stored bytes verbatim: no parse, no re-serialisation.
  return new Response(bytes, {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": JSON_CONTENT_TYPE,
      "Cache-Control": NO_STORE,
      ETag: etag,
    },
  });
}

/** Rejects anything that is not a JSON object with `v === 1` (sync envelope). */
function isSyncDocument(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Not valid UTF-8: the body cannot be a sync document.
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  return (parsed as Record<string, unknown>)["v"] === 1;
}

/**
 * Maps the conditional headers onto `onlyIf`. `If-Match: *` (existence only)
 * cannot be expressed as an R2 etag condition and is treated as unconditional;
 * the app never sends it.
 */
function parseWriteConditions(
  headers: Headers,
): R2ConditionalLike | "conflict" | null {
  const ifMatch = headers.get("If-Match");
  const ifNoneMatch = headers.get("If-None-Match");

  if (ifMatch !== null && ifNoneMatch !== null) return "conflict";

  if (ifMatch !== null) {
    const etag = unquoteEtag(ifMatch);
    if (etag === "" || etag === "*") return null;
    return { etagMatches: etag };
  }

  if (ifNoneMatch !== null) {
    const trimmed = ifNoneMatch.trim();
    if (trimmed === "*") return { etagDoesNotMatch: "*" };
    const etag = unquoteEtag(trimmed);
    if (etag === "") return null;
    return { etagDoesNotMatch: etag };
  }

  return null;
}

async function writeDocument(
  bucket: R2BucketLike,
  key: string,
  request: Request,
  cors: Record<string, string>,
): Promise<Response> {
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    const declaredBytes = Number(declaredLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > SIZE_LIMIT_BYTES) {
      return jsonResponse({ error: "payload-too-large" }, 413, cors);
    }
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch {
    logWorkerEvent("body-read-failed", { path: requestPath(request) });
    return jsonResponse({ error: "bad-request" }, 400, cors);
  }

  // Measure the bytes actually received; never trust Content-Length alone.
  if (bytes.byteLength > SIZE_LIMIT_BYTES) {
    return jsonResponse({ error: "payload-too-large" }, 413, cors);
  }

  if (!isSyncDocument(bytes)) {
    return jsonResponse({ error: "bad-document" }, 400, cors);
  }

  const conditions = parseWriteConditions(request.headers);
  if (conditions === "conflict") {
    return jsonResponse({ error: "bad-precondition" }, 400, cors);
  }

  const putOptions: R2PutOptionsLike = {
    httpMetadata: {
      contentType: JSON_CONTENT_TYPE,
      cacheControl: NO_STORE,
    },
  };
  if (conditions !== null) putOptions.onlyIf = conditions;

  let written: R2ObjectMetaLike | null;
  try {
    // Store the raw bytes the client sent so ETags stay stable across clients.
    written = await bucket.put(key, bytes, putOptions);
  } catch {
    logWorkerEvent("storage-error", {
      operation: "put",
      path: requestPath(request),
    });
    return jsonResponse({ error: "storage-error" }, 500, cors);
  }

  if (written === null) {
    return jsonResponse({ error: "precondition-failed" }, 412, cors);
  }

  return jsonResponse({ ok: true, etag: written.etag }, 200, {
    ...cors,
    ETag: quoteEtag(written.etag),
  });
}

async function deleteAllDocuments(
  bucket: R2BucketLike,
  userHash: string,
  cors: Record<string, string>,
): Promise<Response> {
  const keys = DOC_KINDS.map((kind) => resolveDocKey(kind, userHash));

  let heads: Array<R2ObjectMetaLike | null>;
  try {
    heads = await Promise.all(keys.map((key) => bucket.head(key)));
  } catch {
    logWorkerEvent("storage-error", { operation: "head" });
    return jsonResponse({ error: "storage-error" }, 500, cors);
  }

  const existingKeys = keys.filter(
    (_key, index) => (heads[index] ?? null) !== null,
  );

  try {
    if (existingKeys.length > 0) await bucket.delete(existingKeys);
  } catch {
    logWorkerEvent("storage-error", { operation: "delete" });
    return jsonResponse({ error: "storage-error" }, 500, cors);
  }

  return jsonResponse({ ok: true, deleted: existingKeys.length }, 200, cors);
}

export async function handleRequest(
  request: Request,
  env: Env,
  deps: SyncWorkerDeps,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = request.headers.get("Origin");
  const cors = corsHeaders(origin, env);

  if (!ROUTE_PATHS.has(path)) {
    return jsonResponse({ error: "not-found" }, 404, cors);
  }

  if (request.method === "OPTIONS") {
    return preflightResponse(origin, env, cors);
  }

  const allowedMethods = ALLOWED_METHODS_BY_PATH[path] ?? [];
  if (!allowedMethods.includes(request.method)) {
    return jsonResponse({ error: "method-not-allowed" }, 405, {
      ...cors,
      Allow: allowedMethods.join(", "),
    });
  }

  const token = parseBearerToken(request.headers.get("Authorization"));
  if (token === null) {
    return jsonResponse({ error: "unauthorized" }, 401, cors);
  }

  const auth = await verifyGoogleToken(token, deps.fetchImpl);
  if (!auth.ok) {
    if (auth.kind === "invalid") {
      return jsonResponse({ error: "unauthorized" }, 401, cors);
    }
    logWorkerEvent("google-verifier-unavailable", {
      method: request.method,
      path,
    });
    return jsonResponse({ error: "verifier-unavailable" }, 503, cors);
  }

  const { userHash } = auth;

  if (path === SETTINGS_PATH) {
    const key = resolveDocKey("settings", userHash);
    if (request.method === "GET") {
      return readDocument(env.SYNC_BUCKET, key, request, cors);
    }
    return writeDocument(env.SYNC_BUCKET, key, request, cors);
  }

  if (path === HISTORY_PATH) {
    const part = resolveHistoryPart(url.searchParams.get("part"));
    if (part === null) {
      return jsonResponse({ error: "bad-part" }, 400, cors);
    }
    const key = resolveDocKey(historyDocKind(part), userHash);
    if (request.method === "GET") {
      return readDocument(env.SYNC_BUCKET, key, request, cors);
    }
    return writeDocument(env.SYNC_BUCKET, key, request, cors);
  }

  return deleteAllDocuments(env.SYNC_BUCKET, userHash, cors);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, defaultDeps);
  },
};
