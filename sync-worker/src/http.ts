/**
 * HTTP helpers: JSON responses, ETag quoting/normalising and CORS.
 *
 * ETag notes (verified against
 * https://developers.cloudflare.com/r2/api/workers/workers-api-reference/):
 *  - `R2Object.etag` is unquoted (hex) while `R2Object.httpEtag` is the quoted
 *    form recommended for response headers.
 *  - Conditional writes take the bare etag in `onlyIf.etagMatches` /
 *    `etagDoesNotMatch`, so an incoming `If-Match: W/"abc"` must be stripped of
 *    the weak prefix and quotes before it is compared or forwarded.
 */

import type { Env } from "./types";

/** 5 MB = 5 242 880 bytes (limit for a single PUT body). */
export const SIZE_LIMIT_BYTES = 5_242_880;

export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export const NO_STORE = "no-store";

export const DEFAULT_ALLOWED_ORIGINS = [
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
  "http://localhost:1420",
] as const;

export const PREFLIGHT_ALLOW_METHODS = "GET,PUT,DELETE,OPTIONS";
/**
 * Every request header the app sends that is NOT CORS-safelisted must appear
 * here, otherwise the browser fails the preflight and the request never leaves
 * the webview — a dead sync that unit tests with a fake `fetch` cannot see.
 * `Cache-Control` in particular is sent as `no-cache` on every request
 * (`src/utils/sync/syncClient.ts`) and is not safelisted. Adding a header on
 * the client therefore means adding it here in the same change.
 */
export const PREFLIGHT_ALLOW_HEADERS =
  "Authorization,Content-Type,If-Match,If-None-Match,Cache-Control";
export const PREFLIGHT_MAX_AGE = "600";

/**
 * Response headers the app's JS is allowed to read cross-origin.
 *
 * `ETag` is NOT a CORS-safelisted response header — MDN lists only
 * Cache-Control, Content-Language, Content-Length, Content-Type, Expires,
 * Last-Modified and Pragma as readable by default (see
 * https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Access-Control-Expose-Headers).
 * The client uses `ETag` as the CAS token for `If-Match` / `If-None-Match`, so
 * without this expose header `response.headers.get("ETag")` is `null` in the
 * Tauri webview and every conditional write silently degrades to an
 * unconditional overwrite. Add any future JS-readable header here too.
 */
export const EXPOSED_RESPONSE_HEADERS = "ETag";

export function jsonResponse(
  payload: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": JSON_CONTENT_TYPE,
      "Cache-Control": NO_STORE,
      ...headers,
    },
  });
}

/** Comma separated allowlist from env, falling back to the webview defaults. */
export function allowedOrigins(env: Env): string[] {
  const configured = env.ALLOWED_ORIGINS?.trim();
  if (configured === undefined || configured === "") {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }
  return configured
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin !== "");
}

export function isOriginAllowed(origin: string, env: Env): boolean {
  return allowedOrigins(env).includes(origin);
}

/**
 * Returns the CORS headers for a request Origin, or nothing when the origin is
 * missing/not allowlisted (the browser then blocks the response). A wildcard is
 * never used because the responses carry per-user data.
 *
 * The expose list lives here on purpose: every response that passes CORS
 * (200 GET/PUT, 304, JSON errors, and preflight) is built from these headers,
 * so the CAS token can never be silently unreadable on one branch. RFC 9110 /
 * Fetch only give `Access-Control-Expose-Headers` meaning on actual responses,
 * so its presence on preflight is inert.
 */
export function corsHeaders(
  origin: string | null,
  env: Env,
): Record<string, string> {
  if (origin === null || !isOriginAllowed(origin, env)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": EXPOSED_RESPONSE_HEADERS,
    Vary: "Origin",
  };
}

function stripWeakPrefix(value: string): string {
  return value.toLowerCase().startsWith("w/") ? value.slice(2).trim() : value;
}

/**
 * Normalises a client/header ETag into the bare value R2 stores:
 * `W/"abc"` -> `abc`, `"abc"` -> `abc`, `abc` -> `abc`.
 */
export function unquoteEtag(value: string): string {
  let normalised = stripWeakPrefix(value.trim());
  if (
    normalised.length >= 2 &&
    normalised.startsWith('"') &&
    normalised.endsWith('"')
  ) {
    normalised = normalised.slice(1, -1);
  }
  return normalised.trim();
}

/** Wraps a bare R2 etag into the quoted form required by the ETag header. */
export function quoteEtag(etag: string): string {
  return `"${unquoteEtag(etag)}"`;
}

/**
 * RFC 9110 matching for `If-None-Match`: accepts an optionally weak, quoted,
 * comma separated list (and `*`, which matches any existing representation).
 */
export function etagHeaderMatches(headerValue: string, etag: string): boolean {
  const target = unquoteEtag(etag);
  return headerValue
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .some((entry) => (entry === "*" ? true : unquoteEtag(entry) === target));
}
