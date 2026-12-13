import { describe, expect, it } from "vitest";
import { handleRequest, type SyncWorkerDeps } from "./index";
import { SIZE_LIMIT_BYTES } from "./http";
import type {
  Env,
  FetchLike,
  R2BucketLike,
  R2ConditionalLike,
  R2ObjectBodyLike,
  R2ObjectMetaLike,
  R2PutOptionsLike,
} from "./types";

const WORKER_URL = "https://sync.example.workers.dev";
const GOOD_TOKEN = "fake-google-token-b";
const AUTH_HEADER = `Bearer ${GOOD_TOKEN}`;
const USER_SUB = "google-sub-1";
/** sha256("google-sub-1") computed independently (node:crypto). */
const USER_HASH =
  "5fa2f86ea41c3af8190953524d9b1cfccbea66d5f793488787e9bf5370980c52";
const EMAIL = "User@Example.com";
/** sha256("User@Example.com") computed independently (node:crypto). */
const EMAIL_HASH =
  "24299c4b99779e0b3e7742511429c3faa5f9419efb020605493afe2e70d5e6e3";
const OTHER_HASH =
  "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

const SETTINGS_KEY = `users/${USER_HASH}/settings-v1.json`;
const WATCH_KEY = `users/${USER_HASH}/history-watch-v1.json`;
const COLLECTIONS_KEY = `users/${USER_HASH}/history-collections-v1.json`;
const OTHER_USER_KEY = `users/${OTHER_HASH}/settings-v1.json`;

const SETTINGS_DOC =
  '{\n  "v": 1,\n  "theme": "dark",\n  "title": "Tiếng Việt"\n}';

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
}

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function toBytes(value: ArrayBuffer | Uint8Array | string | null): Uint8Array {
  if (value === null) return new Uint8Array(0);
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  return new Uint8Array(value);
}

/** In-memory R2 stand-in: records every call and mimics conditional puts. */
class FakeBucket implements R2BucketLike {
  readonly calls: string[] = [];
  private readonly objects = new Map<string, StoredObject>();
  private sequence = 0;

  seed(key: string, body: string): string {
    const etag = this.nextEtag();
    this.objects.set(key, { bytes: new TextEncoder().encode(body), etag });
    return etag;
  }

  read(key: string): string | null {
    const record = this.objects.get(key);
    return record === undefined ? null : new TextDecoder().decode(record.bytes);
  }

  has(key: string): boolean {
    return this.objects.has(key);
  }

  private nextEtag(): string {
    this.sequence += 1;
    return this.sequence.toString(16).padStart(8, "0");
  }

  private conditionFails(
    onlyIf: R2ConditionalLike,
    currentEtag: string | undefined,
  ): boolean {
    if (onlyIf.etagMatches !== undefined) {
      if (currentEtag === undefined || currentEtag !== onlyIf.etagMatches)
        return true;
    }
    if (onlyIf.etagDoesNotMatch !== undefined) {
      if (onlyIf.etagDoesNotMatch === "*") return currentEtag !== undefined;
      if (currentEtag === onlyIf.etagDoesNotMatch) return true;
    }
    return false;
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    this.calls.push(`get ${key}`);
    const record = this.objects.get(key);
    if (record === undefined) return null;
    return {
      key,
      etag: record.etag,
      size: record.bytes.byteLength,
      body: streamFrom(record.bytes),
    };
  }

  async head(key: string): Promise<R2ObjectMetaLike | null> {
    this.calls.push(`head ${key}`);
    const record = this.objects.get(key);
    if (record === undefined) return null;
    return { key, etag: record.etag, size: record.bytes.byteLength };
  }

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array | string | null,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectMetaLike | null> {
    this.calls.push(`put ${key}`);
    const existing = this.objects.get(key);
    if (
      options?.onlyIf !== undefined &&
      this.conditionFails(options.onlyIf, existing?.etag)
    ) {
      return null;
    }
    const bytes = toBytes(value);
    const etag = this.nextEtag();
    this.objects.set(key, { bytes, etag });
    return { key, etag, size: bytes.byteLength };
  }

  async delete(key: string | string[]): Promise<void> {
    const keys = typeof key === "string" ? [key] : key;
    for (const entry of keys) {
      this.calls.push(`delete ${entry}`);
      this.objects.delete(entry);
    }
  }
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

function workerRequest(path: string, options: RequestOptions = {}): Request {
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers: new Headers(options.headers ?? {}),
  };
  if (options.body !== undefined) init.body = options.body;
  return new Request(`${WORKER_URL}${path}`, init);
}

function authRequest(path: string, options: RequestOptions = {}): Request {
  return workerRequest(path, {
    ...options,
    headers: { Authorization: AUTH_HEADER, ...options.headers },
  });
}

function makeEnv(bucket: R2BucketLike, allowedOrigins?: string): Env {
  const env: Env = { SYNC_BUCKET: bucket };
  if (allowedOrigins !== undefined) env.ALLOWED_ORIGINS = allowedOrigins;
  return env;
}

function makeDeps(fetchImpl: FetchLike): SyncWorkerDeps {
  return { fetchImpl };
}

function userinfoFetch(
  payload: Record<string, unknown> = {
    sub: USER_SUB,
    email: "user@example.com",
    email_verified: true,
  },
  status = 200,
): FetchLike {
  return async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
}

const unusedVerifier: FetchLike = async () => {
  throw new Error("verifier must not be called");
};

function setup(bucket = new FakeBucket(), allowedOrigins?: string) {
  return {
    bucket,
    env: makeEnv(bucket, allowedOrigins),
    deps: makeDeps(userinfoFetch()),
  };
}

describe("authentication", () => {
  it("returns 401 and never touches R2 when the Authorization header is missing", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      workerRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(unusedVerifier),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 401 when Google rejects the token", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "invalid_token" }, 401)),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 503 (not 401) when the Google verifier is temporarily unavailable", async () => {
    const bucket = new FakeBucket();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "backend" }, 500)),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "verifier-unavailable" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 503 when the verifier call times out or the network fails", async () => {
    const bucket = new FakeBucket();
    const fetchImpl: FetchLike = async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };

    const response = await handleRequest(
      authRequest("/v1/settings"),
      makeEnv(bucket),
      makeDeps(fetchImpl),
    );

    expect(response.status).toBe(503);
    expect(bucket.calls).toEqual([]);
  });
});

describe("key derivation", () => {
  it("stores settings under users/<sha256(sub)>/settings-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: SETTINGS_DOC }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${SETTINGS_KEY}`]);
    expect(bucket.read(SETTINGS_KEY)).toBe(SETTINGS_DOC);
  });

  it("falls back to the email claim for the hash when sub is missing", async () => {
    const { bucket, env, deps } = setup();
    const envWithEmailVerifier = makeEnv(bucket);
    const depsWithEmail = makeDeps(userinfoFetch({ email: EMAIL }));

    const response = await handleRequest(
      authRequest("/v1/history?part=watch", { method: "PUT", body: '{"v":1}' }),
      envWithEmailVerifier,
      depsWithEmail,
    );

    expect(response.status).toBe(200);
    expect(bucket.has(`users/${EMAIL_HASH}/history-watch-v1.json`)).toBe(true);
    expect(bucket.calls).toEqual([
      `put users/${EMAIL_HASH}/history-watch-v1.json`,
    ]);
    // Sanity: the sub-derived env/deps pair is untouched by this case.
    expect(env).toBeDefined();
    expect(deps).toBeDefined();
  });
});

describe("GET document", () => {
  it("returns 404 when the settings document does not exist yet", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings"),
      env,
      deps,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
    expect(bucket.calls).toEqual([`get ${SETTINGS_KEY}`]);
  });

  it("returns the stored bytes verbatim with a quoted ETag and no-store caching", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings"),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SETTINGS_DOC);
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
    expect(response.headers.get("Content-Type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 304 without a body when If-None-Match matches the current ETag", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { "If-None-Match": `"${etag}"` },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
  });

  it("returns 200 when If-None-Match does not match the current ETag", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { "If-None-Match": '"deadbeef"' },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SETTINGS_DOC);
  });
});

describe("PUT document validation", () => {
  it("rejects a body that is not JSON with 400 bad-document", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: "not json at all" }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a JSON body without v === 1", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        body: '{"theme":"dark","v":2}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a JSON array body", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: '[{"v":1}]' }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-document" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects a body larger than 5 MB with 413", async () => {
    const { bucket, env, deps } = setup();
    const oversized = `{"v":1,"pad":"${"a".repeat(SIZE_LIMIT_BYTES)}"}`;

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "PUT", body: oversized }),
      env,
      deps,
    );

    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(
      SIZE_LIMIT_BYTES,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "payload-too-large" });
    expect(bucket.calls).toEqual([]);
  });

  it("rejects early when Content-Length declares more than 5 MB", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "Content-Length": String(SIZE_LIMIT_BYTES + 1) },
        body: '{"v":1}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(413);
    expect(bucket.calls).toEqual([]);
  });
});

describe("conditional writes", () => {
  it("honours If-Match and stores the new document with a fresh ETag", async () => {
    const { bucket, env, deps } = setup();
    const previousEtag = bucket.seed(SETTINGS_KEY, '{"v":1,"theme":"dark"}');
    const nextDoc = '{"v":1,"theme":"light"}';

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": `"${previousEtag}"` },
        body: nextDoc,
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { ok: boolean; etag: string };
    expect(payload.ok).toBe(true);
    expect(payload.etag).not.toBe(previousEtag);
    expect(response.headers.get("ETag")).toBe(`"${payload.etag}"`);
    expect(bucket.read(SETTINGS_KEY)).toBe(nextDoc);
  });

  it("returns 412 and keeps the old content when If-Match does not match", async () => {
    const { bucket, env, deps } = setup();
    const previousDoc = '{"v":1,"theme":"dark"}';
    bucket.seed(SETTINGS_KEY, previousDoc);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": '"deadbeef"' },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(412);
    expect(await response.json()).toEqual({ error: "precondition-failed" });
    expect(bucket.read(SETTINGS_KEY)).toBe(previousDoc);
  });

  it("returns 412 and does not overwrite when If-None-Match * and the document exists", async () => {
    const { bucket, env, deps } = setup();
    const previousDoc = '{"v":1,"theme":"dark"}';
    bucket.seed(SETTINGS_KEY, previousDoc);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(412);
    expect(await response.json()).toEqual({ error: "precondition-failed" });
    expect(bucket.read(SETTINGS_KEY)).toBe(previousDoc);
  });

  it("creates the document when If-None-Match * and it does not exist", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.read(SETTINGS_KEY)).toBe('{"v":1,"theme":"light"}');
  });

  it("treats a weak W/ quoted If-Match as the same ETag", async () => {
    const { bucket, env, deps } = setup();
    const previousEtag = bucket.seed(SETTINGS_KEY, '{"v":1,"theme":"dark"}');

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { "If-Match": `W/"${previousEtag}"` },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.read(SETTINGS_KEY)).toBe('{"v":1,"theme":"light"}');
  });
});

describe("history parts", () => {
  it("maps part=collections to history-collections-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=collections", {
        method: "PUT",
        body: '{"v":1,"favorites":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${COLLECTIONS_KEY}`]);
    expect(bucket.has(WATCH_KEY)).toBe(false);
  });

  it("maps part=watch to history-watch-v1.json", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=watch", {
        method: "PUT",
        body: '{"v":1,"recentTracks":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${WATCH_KEY}`]);
    expect(bucket.has(COLLECTIONS_KEY)).toBe(false);
  });

  it("defaults to history-watch-v1.json when part is missing", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history", {
        method: "PUT",
        body: '{"v":1,"recentTracks":[]}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(bucket.calls).toEqual([`put ${WATCH_KEY}`]);
  });

  it("returns 400 for an unknown part and never touches R2", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/history?part=favorites", {
        method: "PUT",
        body: '{"v":1}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-part" });
    expect(bucket.calls).toEqual([]);
  });
});

describe("routing", () => {
  it("returns 404 for an unknown path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(authRequest("/v1/foo"), env, deps);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not-found" });
    expect(bucket.calls).toEqual([]);
  });

  it("returns 404 for the root path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(authRequest("/"), env, deps);

    expect(response.status).toBe(404);
    expect(bucket.calls).toEqual([]);
  });

  it("returns 405 for an unsupported method on a known path", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "method-not-allowed" });
    expect(bucket.calls).toEqual([]);
  });
});

describe("DELETE /v1/all", () => {
  it("deletes only the three documents of the authenticated user", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, '{"v":1}');
    bucket.seed(WATCH_KEY, '{"v":1}');
    bucket.seed(COLLECTIONS_KEY, '{"v":1}');
    bucket.seed(OTHER_USER_KEY, '{"v":1}');

    const response = await handleRequest(
      authRequest("/v1/all", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: 3 });
    expect(bucket.has(SETTINGS_KEY)).toBe(false);
    expect(bucket.has(WATCH_KEY)).toBe(false);
    expect(bucket.has(COLLECTIONS_KEY)).toBe(false);
    expect(bucket.read(OTHER_USER_KEY)).toBe('{"v":1}');
    expect(bucket.calls.filter((call) => call.includes(OTHER_HASH))).toEqual(
      [],
    );
  });

  it("reports zero deletions when the user has no documents", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(OTHER_USER_KEY, '{"v":1}');

    const response = await handleRequest(
      authRequest("/v1/all", { method: "DELETE" }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deleted: 0 });
    expect(bucket.read(OTHER_USER_KEY)).toBe('{"v":1}');
  });
});

describe("CORS", () => {
  it("echoes an allowlisted Origin with Vary: Origin on a normal response", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://tauri.localhost",
    );
    expect(response.headers.get("Vary")).toBe("Origin");
  });

  it("returns 200 for a GET and exposes the ETag header to cross-origin JS", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("returns 200 for a PUT and exposes the new ETag to cross-origin JS", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { Origin: "tauri://localhost" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).not.toBeNull();
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("exposes the ETag header on a 304 response", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: {
          Origin: "http://tauri.localhost",
          "If-None-Match": `"${etag}"`,
        },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("exposes the ETag header on JSON error responses too", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("does not expose ETag for an origin that is not allowlisted", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Access-Control-Expose-Headers")).toBeNull();
  });

  it("does not emit Access-Control-Allow-Origin for an unknown Origin", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("uses ALLOWED_ORIGINS from the environment when provided", async () => {
    const { bucket, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);
    const env = makeEnv(bucket, "https://sync.example.app");

    const allowed = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://sync.example.app" },
      }),
      env,
      deps,
    );
    const denied = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://sync.example.app",
    );
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("answers preflight OPTIONS with 204 and the allowed methods/headers without auth", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/history", {
        method: "OPTIONS",
        headers: {
          Origin: "http://tauri.localhost",
          "Access-Control-Request-Method": "PUT",
        },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://tauri.localhost",
    );
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET,PUT,DELETE,OPTIONS",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).not.toBeNull();
    expect(response.headers.get("Access-Control-Max-Age")).toBe("600");
    expect(bucket.calls).toEqual([]);
  });

  // Same contract as the http.ts constants: this is what the browser compares
  // against the request headers, so each one is asserted by name.
  const NON_SAFELISTED_CLIENT_HEADERS = [
    "Authorization",
    "Content-Type",
    "If-Match",
    "If-None-Match",
    "Cache-Control",
  ] as const;

  it.each(NON_SAFELISTED_CLIENT_HEADERS)(
    "allows the non-safelisted client header %s on preflight",
    async (header) => {
      const { env, deps } = setup();

      const response = await handleRequest(
        workerRequest("/v1/settings", {
          method: "OPTIONS",
          headers: {
            Origin: "http://tauri.localhost",
            "Access-Control-Request-Method": "PUT",
          },
        }),
        env,
        deps,
      );

      const allowHeaders = response.headers.get("Access-Control-Allow-Headers");
      const allowed = (allowHeaders ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase());
      expect(
        allowed,
        `Access-Control-Allow-Headers is missing "${header}": the browser blocks the request at preflight`,
      ).toContain(header.toLowerCase());
    },
  );

  it("rejects a preflight from an unknown Origin with 403", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/settings", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 404 for a preflight on an unknown path", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/unknown", {
        method: "OPTIONS",
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(404);
  });
});

describe("secret hygiene", () => {
  it("never echoes the bearer token or identity claims in error bodies", async () => {
    const bucket = new FakeBucket();
    const token = "fake-google-token-c";

    const invalidToken = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "invalid_token" }, 401)),
    );
    const unavailable = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(bucket),
      makeDeps(userinfoFetch({ error: "backend" }, 503)),
    );

    for (const response of [invalidToken, unavailable]) {
      const body = await response.text();
      expect(body).not.toContain(token);
      expect(body).not.toContain(USER_SUB);
      expect(body).not.toContain(EMAIL);
      expect(body).not.toContain(USER_HASH);
    }
    expect(bucket.calls).toEqual([]);
  });
});
