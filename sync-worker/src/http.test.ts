import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOWED_ORIGINS,
  EXPOSED_RESPONSE_HEADERS,
  JSON_CONTENT_TYPE,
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
import type { Env } from "./types";

const ETAG = "0a1b2c3d";

function makeEnv(allowedOrigins?: string): Env {
  const env: Env = {
    SYNC_BUCKET: {
      get: async () => null,
      put: async () => null,
      head: async () => null,
      delete: async () => undefined,
    },
  };
  if (allowedOrigins !== undefined) env.ALLOWED_ORIGINS = allowedOrigins;
  return env;
}

describe("size limit", () => {
  it("is exactly 5 MiB in bytes", () => {
    expect(SIZE_LIMIT_BYTES).toBe(5_242_880);
  });
});

describe("etag helpers", () => {
  it("quotes a bare R2 etag", () => {
    expect(quoteEtag(ETAG)).toBe(`"${ETAG}"`);
  });

  it("normalises an already quoted etag instead of double quoting it", () => {
    expect(quoteEtag(`"${ETAG}"`)).toBe(`"${ETAG}"`);
  });

  it("strips a weak W/ prefix and quotes the etag", () => {
    expect(quoteEtag(`W/"${ETAG}"`)).toBe(`"${ETAG}"`);
  });

  it("strips W/ and quotes from a client supplied If-Match value", () => {
    expect(unquoteEtag(`W/"${ETAG}"`)).toBe(ETAG);
    expect(unquoteEtag(`"${ETAG}"`)).toBe(ETAG);
    expect(unquoteEtag(ETAG)).toBe(ETAG);
    expect(unquoteEtag(`  "${ETAG}"  `)).toBe(ETAG);
  });

  it("matches a quoted If-None-Match value against the stored etag", () => {
    expect(etagHeaderMatches(`"${ETAG}"`, ETAG)).toBe(true);
  });

  it("matches a weak or comma separated If-None-Match list", () => {
    expect(etagHeaderMatches(`W/"${ETAG}"`, ETAG)).toBe(true);
    expect(etagHeaderMatches(`"aaaa", "${ETAG}"`, ETAG)).toBe(true);
    expect(etagHeaderMatches(`"aaaa", W/"${ETAG}"`, ETAG)).toBe(true);
  });

  it("does not match a different etag", () => {
    expect(etagHeaderMatches(`"ffff"`, ETAG)).toBe(false);
  });

  it("treats * as matching any existing representation", () => {
    expect(etagHeaderMatches("*", ETAG)).toBe(true);
  });
});

describe("CORS", () => {
  it("allows the four default webview origins when ALLOWED_ORIGINS is unset", () => {
    const env = makeEnv();
    expect([...DEFAULT_ALLOWED_ORIGINS]).toEqual([
      "http://tauri.localhost",
      "https://tauri.localhost",
      "tauri://localhost",
      "http://localhost:1420",
    ]);
    for (const origin of DEFAULT_ALLOWED_ORIGINS) {
      expect(isOriginAllowed(origin, env)).toBe(true);
    }
  });

  it("falls back to defaults when ALLOWED_ORIGINS is blank", () => {
    expect(isOriginAllowed("http://tauri.localhost", makeEnv("   "))).toBe(
      true,
    );
  });

  it("uses a custom comma separated allowlist", () => {
    const env = makeEnv("https://a.example, https://b.example");
    expect(isOriginAllowed("https://b.example", env)).toBe(true);
    expect(isOriginAllowed("https://c.example", env)).toBe(false);
  });

  it("echoes an allowlisted origin verbatim with Vary: Origin", () => {
    expect(corsHeaders("http://tauri.localhost", makeEnv())).toEqual({
      "Access-Control-Allow-Origin": "http://tauri.localhost",
      "Access-Control-Expose-Headers": "ETag",
      Vary: "Origin",
    });
  });

  it("exposes the ETag CAS token to cross-origin JS", () => {
    // ETag is not CORS-safelisted: without this the webview reads null and
    // every If-Match/If-None-Match becomes an unconditional overwrite.
    expect(EXPOSED_RESPONSE_HEADERS).toBe("ETag");
    expect(
      corsHeaders("http://tauri.localhost", makeEnv())[
        "Access-Control-Expose-Headers"
      ],
    ).toBe("ETag");
  });

  it("does not expose any header for a non-allowlisted origin", () => {
    expect(
      corsHeaders("https://evil.example", makeEnv())[
        "Access-Control-Expose-Headers"
      ],
    ).toBeUndefined();
  });

  it("emits no CORS headers for a non-allowlisted origin", () => {
    expect(corsHeaders("https://evil.example", makeEnv())).toEqual({});
  });

  it("emits no CORS headers when the request has no Origin", () => {
    expect(corsHeaders(null, makeEnv())).toEqual({});
  });

  it("never uses a wildcard origin", () => {
    const headers = corsHeaders("http://tauri.localhost", makeEnv());
    expect(headers["Access-Control-Allow-Origin"]).not.toBe("*");
  });

  it("exposes the preflight contract constants", () => {
    expect(PREFLIGHT_ALLOW_METHODS).toBe("GET,PUT,DELETE,OPTIONS");
    expect(PREFLIGHT_MAX_AGE).toBe("600");
  });

  /**
   * Every request header the app sends that is NOT CORS-safelisted must be
   * listed, otherwise the browser fails the preflight and the (fake fetch)
   * unit tests here never notice. Membership is asserted header by header so
   * a missing entry names itself instead of producing a string diff.
   */
  const CLIENT_NON_SAFELISTED_HEADERS = [
    "Authorization",
    "Content-Type",
    "If-Match",
    "If-None-Match",
    "Cache-Control",
  ] as const;

  it.each(CLIENT_NON_SAFELISTED_HEADERS)(
    "allows the non-safelisted client header %s",
    (header) => {
      const allowed = PREFLIGHT_ALLOW_HEADERS.split(",").map((entry) =>
        entry.trim().toLowerCase(),
      );
      expect(
        allowed,
        `PREFLIGHT_ALLOW_HEADERS is missing "${header}": the browser would block every request at preflight`,
      ).toContain(header.toLowerCase());
    },
  );
});

describe("jsonResponse", () => {
  it("serialises JSON with no-store caching and the JSON content type", async () => {
    const response = jsonResponse({ error: "unauthorized" }, 401, {
      "X-Test": "1",
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toBe(JSON_CONTENT_TYPE);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Test")).toBe("1");
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});
