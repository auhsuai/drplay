import "fake-indexeddb/auto";
import type { Track } from "../../../types";
import { db } from "../../../db/db";
import type { SyncDirection, SyncRunOptions } from "./index";
import { parseCollectionsDoc, parseSettingsDoc, parseWatchDoc } from "../syncDocs";
import type { HistoryCollectionsDoc, HistoryWatchDoc, SettingEntry, SettingsDoc } from "../syncDocs";

export interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

export const WORKER = "https://fake.workers.dev";

export const TOKEN = "test-access-token-value";

export const EMAIL = "a@example.com";

export type DocKey = "settings" | "history-watch" | "history-collections";

export interface FakeDoc {
  body: string;
  etag: string;
}

export function jsonResponse(status: number, body: unknown, etag?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(JSON.stringify(body), { status, headers });
}

export function emptyResponse(status: number, etag?: string): Response {
  const headers: Record<string, string> = {};
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(null, { status, headers });
}

export function bare(raw: string): string {
  let value = raw.trim();
  if (value.toLowerCase().startsWith("w/")) value = value.slice(2).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  return value;
}

export function docKeyFor(url: URL): DocKey | null {
  if (url.pathname === "/v1/settings") return "settings";
  if (url.pathname === "/v1/history") {
    const part = url.searchParams.get("part");
    if (part === "watch") return "history-watch";
    if (part === "collections") return "history-collections";
  }
  return null;
}

export class FakeWorker {
  docs = new Map<DocKey, FakeDoc>();
  seq = 0;
  getCalls = 0;
  putCalls = 0;
  urls: string[] = [];
  /** `keepalive` of every request, in call order (false when unset). */
  keepaliveFlags: boolean[] = [];
  /** Statuses the next PUTs answer with, before the real contract applies. */
  forcedPutStatuses: number[] = [];
  /** When set, EVERY request answers with this status (auth tests). */
  forcedStatus: number | null = null;
  /** When true, every request rejects like a transport error. */
  failTransport = false;

  seed(key: DocKey, body: unknown): void {
    const etag = `e${String(++this.seq)}`;
    this.docs.set(key, { body: JSON.stringify(body), etag });
  }

  /** The stored document, or `null` when it does not exist. */
  doc(key: DocKey): unknown {
    const stored = this.docs.get(key);
    if (stored === undefined) return null;
    return JSON.parse(stored.body) as unknown;
  }

  etagOf(key: DocKey): string | null {
    return this.docs.get(key)?.etag ?? null;
  }

  urlsMatching(fragment: string): string[] {
    return this.urls.filter((url) => url.includes(fragment));
  }

  handleGet(key: DocKey, headers: Headers): Response {
    const stored = this.docs.get(key);
    if (stored === undefined) return emptyResponse(404);
    const ifNoneMatch = headers.get("If-None-Match");
    if (ifNoneMatch !== null && bare(ifNoneMatch) === stored.etag) {
      return emptyResponse(304, stored.etag);
    }
    return jsonResponse(200, JSON.parse(stored.body) as unknown, stored.etag);
  }

  handlePut(key: DocKey, headers: Headers, body: string): Response {
    const forced = this.forcedPutStatuses.shift();
    if (forced !== undefined) return emptyResponse(forced);
    const stored = this.docs.get(key);
    const ifMatch = headers.get("If-Match");
    if (ifMatch !== null) {
      if (stored === undefined || bare(ifMatch) !== stored.etag) {
        return emptyResponse(412);
      }
    }
    if (headers.get("If-None-Match") === "*" && stored !== undefined) {
      return emptyResponse(412);
    }
    const etag = `e${String(++this.seq)}`;
    this.docs.set(key, { body, etag });
    return jsonResponse(200, { ok: true, etag }, etag);
  }

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    this.urls.push(raw);
    this.keepaliveFlags.push(init?.keepalive === true);
    const method = init?.method ?? "GET";
    if (method === "PUT") this.putCalls += 1;
    else this.getCalls += 1;

    if (this.failTransport) {
      return Promise.reject(new TypeError("Failed to fetch"));
    }
    if (this.forcedStatus !== null) {
      return Promise.resolve(emptyResponse(this.forcedStatus));
    }

    const key = docKeyFor(new URL(raw));
    if (key === null) return Promise.resolve(emptyResponse(404));
    const headers = new Headers(init?.headers);
    if (method === "PUT") {
      const body = typeof init?.body === "string" ? init.body : "";
      return Promise.resolve(this.handlePut(key, headers, body));
    }
    return Promise.resolve(this.handleGet(key, headers));
  };
}

export const CATEGORIES_ALL = { settings: true, history: true, collections: true };

export const SETTINGS_ONLY = { settings: true, history: false, collections: false };

export const HISTORY_ONLY = { settings: false, history: true, collections: false };

export const COLLECTIONS_ONLY = { settings: false, history: false, collections: true };

export function options(
  direction: SyncDirection = "both",
  categories: Record<
    "settings" | "history" | "collections",
    boolean
  > = CATEGORIES_ALL,
): SyncRunOptions {
  return {
    token: TOKEN,
    email: EMAIL,
    direction,
    categories: { ...categories },
  };
}

export const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
};

export const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "/drive-stream/t2",
};

export function requireSettingsDoc(source: FakeWorker): SettingsDoc {
  const doc = parseSettingsDoc(source.doc("settings"));
  if (doc === null) throw new Error("expected a parsable remote settings doc");
  return doc;
}

export function requireWatchDoc(source: FakeWorker): HistoryWatchDoc {
  const doc = parseWatchDoc(source.doc("history-watch"));
  if (doc === null) throw new Error("expected a parsable remote watch doc");
  return doc;
}

export function requireCollectionsDoc(source: FakeWorker): HistoryCollectionsDoc {
  const doc = parseCollectionsDoc(source.doc("history-collections"));
  if (doc === null) {
    throw new Error("expected a parsable remote collections doc");
  }
  return doc;
}

export function requireEntry(doc: SettingsDoc, key: string): SettingEntry {
  const entry = doc.settings[key];
  if (entry === undefined)
    throw new Error(`expected a synced entry for ${key}`);
  return entry;
}

export async function clearDb(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}
