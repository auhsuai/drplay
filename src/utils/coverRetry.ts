// Folder covers: a transient/aborted image load (rapid pagination, lazy-load
// cancel) must not latch the fallback icon forever. Retry a bounded number of
// times with a cache-busting param the protocol handler ignores, then fall
// back to the folder icon.
export const FOLDER_COVER_MAX_RETRIES = 2;

export function coverRetrySrc(src: string, attempt: number): string {
  if (attempt <= 0) return src;
  return `${src}${src.includes("?") ? "&" : "?"}retry=${String(attempt)}`;
}
