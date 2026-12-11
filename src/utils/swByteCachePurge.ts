import { captureError } from "./errorLog";

// Page-side teardown for the service worker's durable byte cache
// (`drplay-bytes`, see public/sw.js). Logout must leave NO media bytes behind
// for the next account: the SW's own account-keyed namespace already makes an
// old namespace unreachable, and this purge reclaims the disk space too.
//
// Contract: never throws. Callers run it mid-logout, where a browser API
// hiccup must not abort the teardown of the remaining steps.
const BYTE_CACHE_DB_NAME = "drplay-bytes";
const PURGE_MESSAGE_TYPE = "PURGE_BYTE_CACHE";

function reportFailure(operation: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: "swByteCachePurge",
    message: `${operation}-failed: ${err instanceof Error ? err.message : String(err)}`,
  });
}

function getController(): ServiceWorker | null {
  try {
    if (typeof navigator === "undefined") return null;
    if (!("serviceWorker" in navigator)) return null;
    // navigator.serviceWorker can be undefined outside a secure context even
    // though the type declares it as always present.
    const container = navigator.serviceWorker as
      ServiceWorkerContainer | undefined;
    return container?.controller ?? null;
  } catch (err) {
    reportFailure("sw-controller-read", err);
    return null;
  }
}

// Fallback used when no SW controls this page (first load, hardened browser
// mode). Deleting the database directly is best-effort: the request outcomes
// are logged but never block or throw.
function deleteByteCacheDatabaseFallback(): void {
  try {
    if (typeof indexedDB === "undefined") return;
    const request = indexedDB.deleteDatabase(BYTE_CACHE_DB_NAME);
    request.onerror = () => {
      reportFailure("idb-delete", request.error);
    };
    request.onblocked = () => {
      reportFailure("idb-delete-blocked", new Error("blocked"));
    };
  } catch (err) {
    reportFailure("idb-delete", err);
  }
}

/**
 * Asks the controlling service worker to drop its `drplay-bytes` database, or
 * deletes the database directly when no controller can receive the message.
 * Never throws and never rejects.
 */
export function purgeServiceWorkerByteCache(): void {
  try {
    const controller = getController();
    if (controller) {
      try {
        controller.postMessage({ type: PURGE_MESSAGE_TYPE });
        return;
      } catch (err) {
        // A redundant worker throws InvalidStateError on postMessage; the DB
        // may still be on disk, so fall through to the direct delete.
        reportFailure("sw-post", err);
      }
    }
    deleteByteCacheDatabaseFallback();
  } catch (err) {
    reportFailure("purge-byte-cache", err);
  }
}
