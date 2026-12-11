// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { purgeServiceWorkerByteCache } from "./swByteCachePurge";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const BYTE_CACHE_DB_NAME = "drplay-bytes";

function installController(postMessage: (message: unknown) => void): void {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { controller: { postMessage } },
  });
}

function installNoController(): void {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { controller: null },
  });
}

function installFakeIndexedDb(): string[] {
  const deleteCalls: string[] = [];
  vi.stubGlobal("indexedDB", {
    deleteDatabase: (name: string) => {
      deleteCalls.push(name);
      const request = {
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  return deleteCalls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("purgeServiceWorkerByteCache", () => {
  it("posts PURGE_BYTE_CACHE when a service worker controls the page", () => {
    const postMessage = vi.fn();
    installController(postMessage);

    purgeServiceWorkerByteCache();

    expect(postMessage).toHaveBeenCalledWith({ type: "PURGE_BYTE_CACHE" });
  });

  it("deletes drplay-bytes directly when there is no controller", () => {
    installNoController();
    const deleteCalls = installFakeIndexedDb();

    purgeServiceWorkerByteCache();

    expect(deleteCalls).toEqual([BYTE_CACHE_DB_NAME]);
  });

  it("never throws when neither a controller nor IndexedDB exists", () => {
    installNoController();
    vi.stubGlobal("indexedDB", undefined);

    expect(() => {
      purgeServiceWorkerByteCache();
    }).not.toThrow();
  });
});
