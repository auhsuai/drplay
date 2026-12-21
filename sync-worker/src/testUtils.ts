import type { SyncWorkerDeps } from "./index";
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
export const USER_SUB = "google-sub-1";
/** sha256("google-sub-1") computed independently (node:crypto). */
export const USER_HASH =
  "5fa2f86ea41c3af8190953524d9b1cfccbea66d5f793488787e9bf5370980c52";
export const EMAIL = "User@Example.com";
/** sha256("User@Example.com") computed independently (node:crypto). */
export const EMAIL_HASH =
  "24299c4b99779e0b3e7742511429c3faa5f9419efb020605493afe2e70d5e6e3";
export const OTHER_HASH =
  "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

export const SETTINGS_KEY = `users/${USER_HASH}/settings-v1.json`;
export const WATCH_KEY = `users/${USER_HASH}/history-watch-v1.json`;
export const COLLECTIONS_KEY = `users/${USER_HASH}/history-collections-v1.json`;
export const OTHER_USER_KEY = `users/${OTHER_HASH}/settings-v1.json`;

export const SETTINGS_DOC =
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
export class FakeBucket implements R2BucketLike {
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

export function workerRequest(
  path: string,
  options: RequestOptions = {},
): Request {
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers: new Headers(options.headers ?? {}),
  };
  if (options.body !== undefined) init.body = options.body;
  return new Request(`${WORKER_URL}${path}`, init);
}

export function authRequest(
  path: string,
  options: RequestOptions = {},
): Request {
  return workerRequest(path, {
    ...options,
    headers: { Authorization: AUTH_HEADER, ...options.headers },
  });
}

export function makeEnv(bucket: R2BucketLike, allowedOrigins?: string): Env {
  const env: Env = { SYNC_BUCKET: bucket };
  if (allowedOrigins !== undefined) env.ALLOWED_ORIGINS = allowedOrigins;
  return env;
}

export function makeDeps(fetchImpl: FetchLike): SyncWorkerDeps {
  return { fetchImpl };
}

export function userinfoFetch(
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

export const unusedVerifier: FetchLike = async () => {
  throw new Error("verifier must not be called");
};

export function setup(bucket = new FakeBucket(), allowedOrigins?: string) {
  return {
    bucket,
    env: makeEnv(bucket, allowedOrigins),
    deps: makeDeps(userinfoFetch()),
  };
}
