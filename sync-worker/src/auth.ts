/**
 * Google access-token verification.
 *
 * The token is sent in the `Authorization: Bearer` header (never in the query
 * string, which is what Google recommends and what keeps it out of logs):
 * https://developers.google.com/identity/protocols/oauth2/web-server#callinganapi
 * The userinfo endpoint returns OpenID Connect claims (`sub`, `email`,
 * `email_verified`) — see https://developers.google.com/identity/openid-connect/openid-connect
 * and Google's OAuth 2.0 discovery document
 * (https://accounts.google.com/.well-known/openid-configuration).
 *
 * Failure taxonomy matters to the client:
 *  - `invalid`     -> 400/401/403 from Google, or a body without identity => 401
 *  - `unavailable` -> network error, timeout, 5xx, or unreadable body => 503
 *
 * There is exactly ONE attempt with a 5 s abort timeout and no retry: the app
 * already retries later syncs, and a retry here would multiply verifier load
 * while the user waits on a single request.
 */

import type { FetchLike } from "./types";

export const GOOGLE_USERINFO_URL =
  "https://www.googleapis.com/oauth2/v3/userinfo";

export const VERIFIER_TIMEOUT_MS = 5_000;

const INVALID_STATUSES: readonly number[] = [400, 401, 403];

export type AuthResult =
  | { ok: true; userHash: string }
  | { ok: false; kind: "invalid" | "unavailable" };

/** Extracts a non-empty token from `Bearer <token>`, or null when malformed. */
export function parseBearerToken(header: string | null): string | null {
  if (header === null) return null;
  const trimmed = header.trim();
  const separatorIndex = trimmed.indexOf(" ");
  if (separatorIndex === -1) return null;
  const scheme = trimmed.slice(0, separatorIndex);
  if (scheme.toLowerCase() !== "bearer") return null;
  const token = trimmed.slice(separatorIndex + 1).trim();
  return token === "" ? null : token;
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Lowercase hex SHA-256 of the UTF-8 encoding of `value`. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return toHex(digest);
}

function readIdentity(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const sub = record["sub"];
  if (typeof sub === "string" && sub.trim() !== "") return sub.trim();
  const email = record["email"];
  if (typeof email === "string" && email.trim() !== "") return email.trim();
  return null;
}

export async function verifyGoogleToken(
  token: string,
  fetchImpl: FetchLike,
): Promise<AuthResult> {
  const trimmed = token.trim();
  if (trimmed === "") return { ok: false, kind: "invalid" };

  let response: Response;
  try {
    response = await fetchImpl(GOOGLE_USERINFO_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmed}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(VERIFIER_TIMEOUT_MS),
    });
  } catch {
    // Network failure, DNS error or the abort timeout: the token state is unknown.
    return { ok: false, kind: "unavailable" };
  }

  if (INVALID_STATUSES.includes(response.status)) {
    return { ok: false, kind: "invalid" };
  }
  if (!response.ok) {
    // 429/5xx: Google is having trouble, the token itself may still be fine.
    return { ok: false, kind: "unavailable" };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, kind: "unavailable" };
  }

  const identity = readIdentity(payload);
  if (identity === null) return { ok: false, kind: "invalid" };

  return { ok: true, userHash: await sha256Hex(identity) };
}
