/**
 * Minimal structural types for the R2 subset this Worker uses.
 *
 * We intentionally do NOT import `@cloudflare/workers-types`: the Worker has
 * its own tsconfig and no dependencies (see sync-worker/package.json).
 * Sources:
 *  - https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
 *  - https://developers.cloudflare.com/workers/wrangler/configuration/
 */

/** Subset of `R2ObjectBody` returned by `R2Bucket.get`. */
export interface R2ObjectBodyLike {
  key: string;
  /** Unquoted, hex etag (no surrounding quotes). */
  etag: string;
  size: number;
  body: ReadableStream<Uint8Array> | null;
}

/** Subset of `R2Object` (metadata only) returned by `put`/`head`. */
export interface R2ObjectMetaLike {
  key: string;
  /** Unquoted, hex etag (no surrounding quotes). */
  etag: string;
  size: number;
}

/** Subset of `R2Conditional` (https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations). */
export interface R2ConditionalLike {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface R2PutOptionsLike {
  onlyIf?: R2ConditionalLike;
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
  };
}

/**
 * Subset of the R2 bucket binding this Worker needs.
 * `put` resolves to `null` when the `onlyIf` precondition fails.
 */
export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string | null,
    options?: R2PutOptionsLike,
  ): Promise<R2ObjectMetaLike | null>;
  head(key: string): Promise<R2ObjectMetaLike | null>;
  delete(key: string | string[]): Promise<void>;
}

/** Bindings + vars available to the Worker at runtime. */
export interface Env {
  SYNC_BUCKET: R2BucketLike;
  /** Comma-separated CORS allowlist. Blank/absent falls back to DEFAULT_ALLOWED_ORIGINS. */
  ALLOWED_ORIGINS?: string;
}

/** Injectable `fetch` so the Google verifier can be unit-tested without network. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
