import { describe, expect, it } from "vitest";
import {
  GOOGLE_USERINFO_URL,
  VERIFIER_TIMEOUT_MS,
  parseBearerToken,
  sha256Hex,
  verifyGoogleToken,
} from "./auth";
import type { FetchLike } from "./types";

const USER_SUB = "google-sub-1";
/** sha256("google-sub-1") computed independently (node:crypto) for this test. */
const USER_SUB_SHA256 =
  "5fa2f86ea41c3af8190953524d9b1cfccbea66d5f793488787e9bf5370980c52";
const EMAIL = "User@Example.com";
/** sha256("User@Example.com") computed independently (node:crypto) for this test. */
const EMAIL_SHA256 =
  "24299c4b99779e0b3e7742511429c3faa5f9419efb020605493afe2e70d5e6e3";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function recordingFetch(
  respond: (call: FetchCall) => Response | Promise<Response>,
): { fetchImpl: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: FetchCall = { url, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetchImpl };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseBearerToken", () => {
  it("extracts a non-empty token from a Bearer header", () => {
    expect(parseBearerToken("Bearer abc123")).toBe("abc123");
  });

  it("accepts a lowercase scheme and trims surrounding whitespace", () => {
    expect(parseBearerToken("  bearer   abc123  ")).toBe("abc123");
  });

  it("rejects a header with a different scheme", () => {
    expect(parseBearerToken("Basic abc123")).toBeNull();
  });

  it("rejects a Bearer header with an empty token", () => {
    expect(parseBearerToken("Bearer    ")).toBeNull();
  });

  it("rejects a missing header or a scheme without a token", () => {
    expect(parseBearerToken(null)).toBeNull();
    expect(parseBearerToken("Bearer")).toBeNull();
  });
});

describe("sha256Hex", () => {
  it("hashes UTF-8 input into lowercase hex", async () => {
    expect(await sha256Hex(USER_SUB)).toBe(USER_SUB_SHA256);
    expect(await sha256Hex(EMAIL)).toBe(EMAIL_SHA256);
    expect(await sha256Hex("tiếng việt có dấu")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("verifyGoogleToken", () => {
  it("sends the token in the Authorization header (never in the URL) and hashes the sub claim", async () => {
    const token = "fake-google-token-a";
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({
        sub: USER_SUB,
        email: "user@example.com",
        email_verified: true,
      }),
    );

    const result = await verifyGoogleToken(token, fetchImpl);

    expect(result).toEqual({ ok: true, userHash: USER_SUB_SHA256 });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(GOOGLE_USERINFO_URL);
    expect(call?.url).not.toContain(token);
    const headers = new Headers(call?.init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(call?.init?.method).toBe("GET");
  });

  it("applies a 5 second abort timeout and does not retry the verifier call", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ sub: USER_SUB }),
    );

    await verifyGoogleToken("token", fetchImpl);

    expect(VERIFIER_TIMEOUT_MS).toBe(5_000);
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls).toHaveLength(1);
  });

  it("falls back to the email claim when sub is missing", async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ email: EMAIL }));

    expect(await verifyGoogleToken("token", fetchImpl)).toEqual({
      ok: true,
      userHash: EMAIL_SHA256,
    });
  });

  it("maps a 401 from Google to an invalid token", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("{}", { status: 401 }),
    );

    expect(await verifyGoogleToken("expired", fetchImpl)).toEqual({
      ok: false,
      kind: "invalid",
    });
  });

  it("maps a 400 from Google to an invalid token", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("{}", { status: 400 }),
    );

    expect(await verifyGoogleToken("broken", fetchImpl)).toEqual({
      ok: false,
      kind: "invalid",
    });
  });

  it("maps a 5xx from Google to unavailable (not invalid)", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("boom", { status: 503 }),
    );

    expect(await verifyGoogleToken("token", fetchImpl)).toEqual({
      ok: false,
      kind: "unavailable",
    });
  });

  it("maps a network error or timeout rejection to unavailable", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };

    expect(await verifyGoogleToken("token", fetchImpl)).toEqual({
      ok: false,
      kind: "unavailable",
    });
  });

  it("maps an unparsable 200 response body to unavailable", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("not-json", { status: 200 }),
    );

    expect(await verifyGoogleToken("token", fetchImpl)).toEqual({
      ok: false,
      kind: "unavailable",
    });
  });

  it("rejects a payload with neither sub nor email as invalid", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({ name: "No identity" }),
    );

    expect(await verifyGoogleToken("token", fetchImpl)).toEqual({
      ok: false,
      kind: "invalid",
    });
  });

  it("rejects a blank token without calling the verifier", async () => {
    const { fetchImpl, calls } = recordingFetch(() =>
      jsonResponse({ sub: USER_SUB }),
    );

    expect(await verifyGoogleToken("   ", fetchImpl)).toEqual({
      ok: false,
      kind: "invalid",
    });
    expect(calls).toHaveLength(0);
  });
});
