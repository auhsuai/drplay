/**
 * Schema v23 migration: move source URL/href/slug/logos out of Dexie and into
 * the Rust source registry. Old rows are sent to Rust once (opaque IDs come
 * back); when Rust is unavailable the rows keep their display fields and are
 * marked `unopenable`/`sourceUnavailable` instead of being deleted.
 *
 * Runs inside Dexie's upgrade transaction. The Tauri invoke inside is awaited
 * by Dexie; tests mock it. Any failure falls back to display-only rows.
 */
import type { Transaction } from "dexie";
import type { TrackStpMeta } from "../types";
import { isCanonicalOpaqueId } from "../utils/sourceIds";

type Row = Record<string, unknown>;

interface LooseTable {
  toArray(): Promise<Row[]>;
  bulkPut(items: readonly Row[]): Promise<unknown>;
  bulkDelete(keys: readonly unknown[]): Promise<unknown>;
}

interface LegacyRecord {
  kind: "hhpanda_show" | "hhpanda_episode" | "stp_show" | "sports_match";
  oldSlug?: string | undefined;
  ep?: string | undefined;
  sv?: number | undefined;
  postId?: string | undefined;
  href?: string | undefined;
  url?: string | undefined;
  thumbnail?: string | undefined;
  poster?: string | undefined;
  matchId?: string | undefined;
  footybiteUrl?: string | undefined;
  homeLogo?: string | undefined;
  awayLogo?: string | undefined;
  sources?: string[] | undefined;
}

interface LegacyResult {
  id?: string | undefined;
  sourceId?: string | undefined;
  coverPath?: string | undefined;
  homeLogoId?: string | undefined;
  awayLogoId?: string | undefined;
  sources?: string[] | undefined;
}

function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function getLocalStorage(): Storage | null {
  const storage = (globalThis as { localStorage?: Storage }).localStorage;
  return storage ?? null;
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic opaque fallback ID for rows Rust could not import. */
function fallbackId(prefix: string, parts: readonly string[]): string {
  const joined = parts.join("\u0000");
  const a = fnv1a(joined, 0x811c9dc5).toString(16).padStart(8, "0");
  const b = fnv1a(`${joined}#2`, 0x9e3779b9).toString(16).padStart(8, "0");
  return `${prefix}_${a}${b}`;
}

function hhpandaShowKey(slug: string): string {
  return `hh:${slug}`;
}
function hhpandaEpisodeKey(
  slug: string,
  ep: string,
  sv: number,
  postId: string,
  href: string,
): string {
  return `he:${slug}\u0000${ep}\u0000${String(sv)}\u0000${postId}\u0000${href}`;
}
function stpShowKey(slug: string): string {
  return `st:${slug}`;
}
function isFallbackStpShowId(value: string): boolean {
  return value.startsWith("vs2_") && !isCanonicalOpaqueId(value, "vs2");
}
function isFallbackStpSyntheticId(value: string): boolean {
  if (value.startsWith("stp-show:")) {
    return isFallbackStpShowId(value.slice("stp-show:".length));
  }
  const match = /^stp:([^:]+):(.+)$/.exec(value);
  return match?.[1] !== undefined && isFallbackStpShowId(match[1]);
}
function markFallbackTracks(
  value: unknown,
  seen: Set<object> = new Set(),
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const next: unknown[] = [];
    for (const entry of value) {
      const result = markFallbackTracks(entry, seen);
      if (result.changed) changed = true;
      next.push(result.value);
    }
    return { value: changed ? next : value, changed };
  }
  if (!isRecord(value) || seen.has(value)) {
    return { value, changed: false };
  }
  seen.add(value);
  const next: Row = { ...value };
  let changed = false;
  const stp = isRecord(value.stp) ? value.stp : undefined;
  const slug = stp !== undefined ? text(stp.slug) : undefined;
  const fallbackId =
    typeof value.id === "string" && isFallbackStpSyntheticId(value.id);
  if ((slug !== undefined && isFallbackStpShowId(slug)) || fallbackId) {
    if (value.sourceUnavailable !== true) {
      next.sourceUnavailable = true;
      changed = true;
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "stp") continue;
    if (typeof entry === "object" && entry !== null) {
      const result = markFallbackTracks(entry, seen);
      if (result.changed) {
        next[key] = result.value;
        changed = true;
      }
    }
  }
  seen.delete(value);
  return { value: changed ? next : value, changed };
}
function sportsMatchKey(matchId: string): string {
  return `sp:${matchId}`;
}

class RecordCollector {
  records: LegacyRecord[] = [];
  private indexByKey = new Map<string, number>();

  add(key: string, record: LegacyRecord): void {
    if (this.indexByKey.has(key)) return;
    this.indexByKey.set(key, this.records.length);
    this.records.push(record);
  }

  index(key: string): number | undefined {
    return this.indexByKey.get(key);
  }
}

async function collect(
  tx: Transaction,
): Promise<{ records: LegacyRecord[]; collector: RecordCollector }> {
  const table = (name: string) =>
    tx.table(name) as unknown as LooseTable;
  const collector = new RecordCollector();

  const hhpandaShows = await table("hhpandaShows").toArray();
  for (const row of hhpandaShows) {
    const oldSlug = text(row.slug);
    if (oldSlug === undefined) continue;
    collector.add(hhpandaShowKey(oldSlug), {
      kind: "hhpanda_show",
      oldSlug,
      url: text(row.url),
      thumbnail: text(row.thumbnail),
    });
  }

  const hhpandaEpisodes = await table("hhpandaEpisodes").toArray();
  for (const row of hhpandaEpisodes) {
    const oldSlug = text(row.showSlug);
    const ep = text(row.ep);
    const postId = text(row.postId);
    const href = text(row.href);
    const sv = typeof row.sv === "number" ? row.sv : undefined;
    if (oldSlug === undefined || ep === undefined) continue;
    // Ensure a show record exists even when the parent show row is missing.
    collector.add(hhpandaShowKey(oldSlug), {
      kind: "hhpanda_show",
      oldSlug,
    });
    if (postId === undefined || href === undefined || sv === undefined) continue;
    collector.add(hhpandaEpisodeKey(oldSlug, ep, sv, postId, href), {
      kind: "hhpanda_episode",
      oldSlug,
      ep,
      sv,
      postId,
      href,
    });
  }

  const stpShows = await table("stpShows").toArray();
  for (const row of stpShows) {
    const oldSlug = text(row.slug);
    if (oldSlug === undefined) continue;
    collector.add(stpShowKey(oldSlug), {
      kind: "stp_show",
      oldSlug,
      url: text(row.url),
      poster: text(row.poster),
    });
  }

  const stpEpisodes = await table("stpEpisodes").toArray();
  for (const row of stpEpisodes) {
    const oldSlug = text(row.showSlug);
    if (oldSlug === undefined) continue;
    collector.add(stpShowKey(oldSlug), {
      kind: "stp_show",
      oldSlug,
    });
  }

  const sportsRows = await table("sportsFixtures").toArray();
  for (const row of sportsRows) {
    const matchId = text(row.id);
    if (matchId === undefined) continue;
    collector.add(sportsMatchKey(matchId), {
      kind: "sports_match",
      matchId,
      footybiteUrl: text(row.footybiteUrl),
      homeLogo: text(row.homeTeamLogo),
      awayLogo: text(row.awayTeamLogo),
      sources: arr(row.sources)
        .map((entry) => text(entry))
        .filter((entry): entry is string => entry !== undefined),
    });
  }

  const collectTrack = (raw: unknown): void => {
    if (!isRecord(raw)) return;
    const hh = isRecord(raw.hhpanda) ? raw.hhpanda : undefined;
    if (hh !== undefined) {
      const oldSlug = text(hh.slug);
      const ep = text(hh.ep);
      if (oldSlug !== undefined) {
        collector.add(hhpandaShowKey(oldSlug), {
          kind: "hhpanda_show",
          oldSlug,
        });
        if (ep !== undefined) {
          for (const source of arr(hh.sources)) {
            if (!isRecord(source)) continue;
            const postId = text(source.postId);
            const href = text(source.href);
            const sv = typeof source.sv === "number" ? source.sv : undefined;
            if (postId === undefined || href === undefined || sv === undefined) {
              continue;
            }
            collector.add(hhpandaEpisodeKey(oldSlug, ep, sv, postId, href), {
              kind: "hhpanda_episode",
              oldSlug,
              ep,
              sv,
              postId,
              href,
            });
          }
        }
      }
    }
    const stp = isRecord(raw.stp) ? raw.stp : undefined;
    const stpSlug = stp !== undefined ? text(stp.slug) : undefined;
    if (stpSlug !== undefined) {
      collector.add(stpShowKey(stpSlug), {
        kind: "stp_show",
        oldSlug: stpSlug,
        poster: stp !== undefined ? text(stp.poster) : undefined,
      });
    }
  };

  const recentRows = await table("recentTracksV2").toArray();
  for (const row of recentRows) collectTrack(row.track);
  const playCountRows = await table("playCountsV2").toArray();
  for (const row of playCountRows) collectTrack(row.track);
  const favoriteRows = await table("favoritesV2").toArray();
  for (const row of favoriteRows) collectTrack(row);
  const playlistRows = await table("playlists").toArray();
  for (const row of playlistRows) {
    for (const track of arr(row.tracks)) collectTrack(track);
  }

  const kvRows = await table("kv").toArray();
  for (const row of kvRows) collectPersistedTracks(row.key, row.value, collectTrack);

  try {
    const storage = getLocalStorage();
    if (storage !== null) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key === null || !key.startsWith("drplay_last_session")) continue;
        const raw = storage.getItem(key);
        if (raw === null) continue;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed)) collectTrack(parsed.track);
        } catch {
          // Corrupt session is handled by the normal reader; ignore here.
        }
      }
    }
  } catch {
    // Worker/no-localStorage realm: session is cleaned on read later.
  }

  return { records: collector.records, collector };
}

function collectPersistedTracks(
  key: unknown,
  value: unknown,
  collectTrack: (raw: unknown) => void,
): void {
  const keyText = text(key) ?? "";
  const isQueue = keyText.includes("drplay_queue");
  const isSession = keyText.includes("drplay_last_session");
  if (!isQueue && !isSession) return;
  if (Array.isArray(value)) {
    if (isQueue) {
      for (const entry of value) collectTrack(entry);
    }
    return;
  }
  if (!isRecord(value)) return;
  if (isQueue) {
    for (const entry of arr(value.tracks)) collectTrack(entry);
  } else if (isSession) {
    collectTrack(value.track);
  }
}

type TauriInternals = {
  invoke?: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
};

async function invokeLegacyImport(records: LegacyRecord[]): Promise<LegacyResult[] | null> {
  if (records.length === 0) return [];
  try {
    // Talk to the webview bridge directly so the db module (also loaded by the
    // search worker, which cannot code-split) never imports the Tauri API.
    const bridge = (
      globalThis as typeof globalThis & { __TAURI_INTERNALS__?: TauriInternals }
    ).__TAURI_INTERNALS__;
    if (typeof bridge?.invoke !== "function") return null;
    const raw: unknown = await bridge.invoke("source_migrate_legacy", { records });
    if (Array.isArray(raw) && raw.length === records.length) {
      return raw as LegacyResult[];
    }
    console.warn("[source-migration] legacy import returned an unexpected shape");
    return null;
  } catch {
    console.warn("[source-migration] legacy import unavailable; using display-only fallback");
    return null;
  }
}

export async function migrateLegacySourceSurface(tx: Transaction): Promise<void> {
  const table = (name: string) => tx.table(name) as unknown as LooseTable;
  const { records, collector } = await collect(tx);
  const results = await invokeLegacyImport(records);
  const importOk = results !== null;
  const resultAt = (key: string): LegacyResult | undefined => {
    const index = collector.index(key);
    if (index === undefined || results === null) return undefined;
    return results[index];
  };

  const showIdFor = (kind: "hhpanda" | "stp", oldSlug: string): string | undefined => {
    if (!importOk) return undefined;
    const key = kind === "hhpanda" ? hhpandaShowKey(oldSlug) : stpShowKey(oldSlug);
    const id = resultAt(key)?.id;
    return id !== undefined && id.trim() !== "" ? id : undefined;
  };
  const opaqueShowId = (kind: "hhpanda" | "stp", oldSlug: string): string =>
    showIdFor(kind, oldSlug) ??
    fallbackId(kind === "hhpanda" ? "vs1" : "vs2", ["show", oldSlug]);

  const trackIdMap = new Map<string, string>();

  const migrateTrack = (raw: unknown): Row | null => {
    if (!isRecord(raw)) return null;
    const oldId = text(raw.id) ?? "";
    const hh = isRecord(raw.hhpanda) ? raw.hhpanda : undefined;
    if (hh !== undefined) {
      const oldSlug = text(hh.slug) ?? "";
      const ep = text(hh.ep) ?? "";
      const oldSources = arr(hh.sources);
      const newSources: Array<{ sv: 1 | 2; id: string }> = [];
      let complete = oldSlug !== "" && ep !== "" && oldSources.length > 0;
      for (const source of oldSources) {
        if (!isRecord(source)) {
          complete = false;
          continue;
        }
        const sv = source.sv === 1 || source.sv === 2 ? source.sv : undefined;
        const postId = text(source.postId) ?? "";
        const href = text(source.href) ?? "";
        if (sv === undefined || postId === "" || href === "") {
          complete = false;
          continue;
        }
        const res = resultAt(hhpandaEpisodeKey(oldSlug, ep, sv, postId, href));
        if (res?.sourceId === undefined) {
          complete = false;
          continue;
        }
        newSources.push({ sv, id: res.sourceId });
      }
      const showId = showIdFor("hhpanda", oldSlug);
      const rest: Row = { ...raw };
      delete rest.hhpanda;
      delete rest.stp;
      delete rest.sourceUnavailable;
      if (complete && showId !== undefined) {
        const nextId = `hhpanda:${showId}:${ep}`;
        trackIdMap.set(oldId, nextId);
        const meta: Row = {
          slug: showId,
          ep,
          sources: newSources.sort((a, b) => a.sv - b.sv),
          ...(text(hh.label) !== undefined ? { label: text(hh.label) } : {}),
          ...(hh.isNew === true ? { isNew: true } : {}),
        };
        return { ...rest, id: nextId, hhpanda: meta };
      }
      const nextId = `legacy:${fallbackId("lt", [oldId !== "" ? oldId : oldSlug + "\u0000" + ep])}`;
      trackIdMap.set(oldId, nextId);
      return {
        ...rest,
        id: nextId,
        source: text(raw.source) ?? "hhpanda",
        sourceUnavailable: true,
      };
    }

    const stp = isRecord(raw.stp) ? raw.stp : undefined;
    if (stp !== undefined) {
      const oldSlug = text(stp.slug) ?? "";
      const ep = text(stp.ep) ?? "";
      const showId = showIdFor("stp", oldSlug);
      const rest: Row = { ...raw };
      delete rest.hhpanda;
      delete rest.stp;
      delete rest.sourceUnavailable;
      if (oldSlug !== "" && ep !== "" && showId !== undefined) {
        const nextId = `stp:${showId}:${ep}`;
        trackIdMap.set(oldId, nextId);
        const meta: TrackStpMeta = {
          slug: showId,
          ep,
          ...(text(stp.label) !== undefined ? { label: text(stp.label) } : {}),
          servers: arr(stp.servers)
            .map((entry) => text(entry))
            .filter((entry): entry is string => entry !== undefined),
          hasHx: stp.hasHx === true,
          hasKp: stp.hasKp === true,
          ...(stp.isNew === true ? { isNew: true } : {}),
        };
        return { ...rest, id: nextId, stp: meta };
      }
      const nextId = `legacy:${fallbackId("lt", [oldId !== "" ? oldId : oldSlug + "\u0000" + ep])}`;
      trackIdMap.set(oldId, nextId);
      return {
        ...rest,
        id: nextId,
        source: text(raw.source) ?? "sieutamphim",
        sourceUnavailable: true,
      };
    }
    return null;
  };

  // --- hhpandaShows -------------------------------------------------------
  {
    const rows = await table("hhpandaShows").toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const oldSlug = text(row.slug) ?? "";
      const res = resultAt(hhpandaShowKey(oldSlug));
      const resId = res?.id;
      const success = resId !== undefined && resId.trim() !== "";
      const newId = success ? resId : opaqueShowId("hhpanda", oldSlug);
      deleteKeys.push([row.accountId, oldSlug]);
      const hasCover =
        success &&
        (text(row.thumbnail) !== undefined ||
          text(row.coverPath) !== undefined ||
          res?.coverPath !== undefined);
      const next: Row = {
        accountId: row.accountId,
        slug: newId,
        title: row.title,
        updatedAt: row.updatedAt,
      };
      if (text(row.enName) !== undefined) next.enName = row.enName;
      if (text(row.modified) !== undefined) next.modified = row.modified;
      if (hasCover) next.hasCover = true;
      if (success && res?.coverPath !== undefined) next.coverPath = res.coverPath;
      if (!success) next.unopenable = true;
      nextRows.push(next);
    }
    if (deleteKeys.length > 0) {
      await table("hhpandaShows").bulkDelete(deleteKeys);
      await table("hhpandaShows").bulkPut(nextRows);
    }
  }

  // --- hhpandaEpisodes ----------------------------------------------------
  {
    const rows = await table("hhpandaEpisodes").toArray();
    if (rows.length > 0) {
      const deleteKeys: unknown[] = [];
      const nextRows: Row[] = [];
      for (const row of rows) {
        const oldSlug = text(row.showSlug) ?? "";
        const ep = text(row.ep) ?? "";
        const sv = typeof row.sv === "number" ? row.sv : 1;
        const postId = text(row.postId) ?? "";
        const href = text(row.href) ?? "";
        const res = resultAt(hhpandaEpisodeKey(oldSlug, ep, sv, postId, href));
        const sourceId = res?.sourceId;
        const success = sourceId !== undefined && sourceId.trim() !== "";
        const showId = res?.id ?? opaqueShowId("hhpanda", oldSlug);
        deleteKeys.push([row.accountId, oldSlug, row.ep, row.sv]);
        const next: Row = {
          accountId: row.accountId,
          showSlug: showId,
          ep: row.ep,
          sv: row.sv,
          sourceId: success ? sourceId : fallbackId("ve1", ["ep", oldSlug, ep, String(sv)]),
          updatedAt: row.updatedAt,
        };
        if (text(row.label) !== undefined) next.label = row.label;
        if (row.isNew === true) next.isNew = true;
        if (!success) next.unopenable = true;
        nextRows.push(next);
      }
      await table("hhpandaEpisodes").bulkDelete(deleteKeys);
      await table("hhpandaEpisodes").bulkPut(nextRows);
    }
  }

  // --- stpShows -----------------------------------------------------------
  {
    const rows = await table("stpShows").toArray();
    if (rows.length > 0) {
      const deleteKeys: unknown[] = [];
      const nextRows: Row[] = [];
      for (const row of rows) {
        const oldSlug = text(row.slug) ?? "";
        const res = resultAt(stpShowKey(oldSlug));
        const resId = res?.id;
        const success = resId !== undefined && resId.trim() !== "";
        const newId = success ? resId : opaqueShowId("stp", oldSlug);
        deleteKeys.push([row.accountId, oldSlug]);
        const hasCover =
          success &&
          (text(row.poster) !== undefined ||
            text(row.coverPath) !== undefined ||
            res?.coverPath !== undefined);
        const next: Row = {
          accountId: row.accountId,
          slug: newId,
          title: row.title,
          updatedAt: row.updatedAt,
        };
        if (text(row.lastmod) !== undefined) next.lastmod = row.lastmod;
        if (hasCover) next.hasCover = true;
        if (success && res?.coverPath !== undefined) next.coverPath = res.coverPath;
        if (!success) next.unopenable = true;
        nextRows.push(next);
      }
      await table("stpShows").bulkDelete(deleteKeys);
      await table("stpShows").bulkPut(nextRows);
    }
  }

  // --- stpEpisodes --------------------------------------------------------
  {
    const rows = await table("stpEpisodes").toArray();
    if (rows.length > 0) {
      const deleteKeys: unknown[] = [];
      const nextRows: Row[] = [];
      for (const row of rows) {
        const oldSlug = text(row.showSlug) ?? "";
        const showId = opaqueShowId("stp", oldSlug);
        const openable = showIdFor("stp", oldSlug) !== undefined;
        deleteKeys.push([row.accountId, oldSlug, row.ep]);
        const next: Row = {
          ...row,
          showSlug: showId,
        };
        if (!openable) next.unopenable = true;
        nextRows.push(next);
      }
      await table("stpEpisodes").bulkDelete(deleteKeys);
      await table("stpEpisodes").bulkPut(nextRows);
    }
  }

  // --- sync scopes --------------------------------------------------------
  for (const [tableName, kind] of [
    ["hhpandaSync", "hhpanda"],
    ["stpSync", "stp"],
  ] as const) {
    const rows = await table(tableName).toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const scope = text(row.scope) ?? "";
      if (!scope.startsWith("show:")) continue;
      const oldSlug = scope.slice("show:".length);
      const newId = opaqueShowId(kind, oldSlug);
      const newScope = `show:${newId}`;
      if (newScope === scope) continue;
      deleteKeys.push([row.accountId, scope]);
      nextRows.push({ ...row, scope: newScope });
    }
    if (deleteKeys.length > 0) {
      await table(tableName).bulkDelete(deleteKeys);
      await table(tableName).bulkPut(nextRows);
    }
  }

  // --- sportsFixtures -----------------------------------------------------
  {
    const rows = await table("sportsFixtures").toArray();
    if (rows.length > 0) {
      const nextRows: Row[] = [];
      for (const row of rows) {
        const matchId = text(row.id) ?? "";
        const res = resultAt(sportsMatchKey(matchId));
        const next: Row = { ...row };
        delete next.footybiteUrl;
        delete next.homeTeamLogo;
        delete next.awayTeamLogo;
        delete next.homeTeamLogoId;
        delete next.awayTeamLogoId;
        if (res?.homeLogoId !== undefined) next.homeTeamLogoId = res.homeLogoId;
        if (res?.awayLogoId !== undefined) next.awayTeamLogoId = res.awayLogoId;
        if (res?.sources !== undefined) {
          next.sources = res.sources;
        } else {
          next.sources = ["sports-source"];
        }
        nextRows.push(next);
      }
      await table("sportsFixtures").bulkPut(nextRows);
    }
  }

  // --- shared track rewrite helper ---------------------------------------
  const hasChanged = (before: unknown, after: unknown): boolean =>
    JSON.stringify(before) !== JSON.stringify(after);

  // recentTracksV2
  {
    const rows = await table("recentTracksV2").toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const migrated = migrateTrack(row.track);
      if (migrated === null || !hasChanged(row.track, migrated)) continue;
      deleteKeys.push([row.userEmail, row.id]);
      nextRows.push({ ...row, id: migrated.id, track: migrated });
    }
    if (deleteKeys.length > 0) {
      await table("recentTracksV2").bulkDelete(deleteKeys);
      await table("recentTracksV2").bulkPut(nextRows);
    }
  }

  // playCountsV2
  {
    const rows = await table("playCountsV2").toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const migrated = migrateTrack(row.track);
      if (migrated === null || !hasChanged(row.track, migrated)) continue;
      deleteKeys.push([row.userEmail, row.id]);
      nextRows.push({ ...row, id: migrated.id, track: migrated });
    }
    if (deleteKeys.length > 0) {
      await table("playCountsV2").bulkDelete(deleteKeys);
      await table("playCountsV2").bulkPut(nextRows);
    }
  }

  // favoritesV2 (track stored FLAT)
  {
    const rows = await table("favoritesV2").toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const migrated = migrateTrack(row);
      if (migrated === null || !hasChanged(row, migrated)) continue;
      deleteKeys.push([row.userEmail, row.id]);
      nextRows.push(migrated);
    }
    if (deleteKeys.length > 0) {
      await table("favoritesV2").bulkDelete(deleteKeys);
      await table("favoritesV2").bulkPut(nextRows);
    }
  }

  // playlists (tracks array)
  {
    const rows = await table("playlists").toArray();
    const nextRows: Row[] = [];
    for (const row of rows) {
      const tracks = arr(row.tracks);
      let changed = false;
      const nextTracks: unknown[] = [];
      for (const entry of tracks) {
        const migrated = migrateTrack(entry);
        if (migrated !== null && hasChanged(entry, migrated)) {
          changed = true;
          nextTracks.push(migrated);
        } else {
          nextTracks.push(entry);
        }
      }
      if (changed) nextRows.push({ ...row, tracks: nextTracks });
    }
    if (nextRows.length > 0) await table("playlists").bulkPut(nextRows);
  }

  // Synthetic ID rewrite for folderVisits / pins.
  const migrateSyntheticId = (id: string): string => {
    const mappedTrack = trackIdMap.get(id);
    if (mappedTrack !== undefined) return mappedTrack;
    if (id.startsWith("hhpanda-show:")) {
      const oldSlug = id.slice("hhpanda-show:".length);
      return `hhpanda-show:${opaqueShowId("hhpanda", oldSlug)}`;
    }
    if (id.startsWith("stp-show:")) {
      const oldSlug = id.slice("stp-show:".length);
      return `stp-show:${opaqueShowId("stp", oldSlug)}`;
    }
    const hhEpisode = /^hhpanda:([^:]+):(.+)$/.exec(id);
    if (hhEpisode?.[1] !== undefined && hhEpisode[2] !== undefined) {
      return `hhpanda:${opaqueShowId("hhpanda", hhEpisode[1])}:${hhEpisode[2]}`;
    }
    const stpEpisode = /^stp:([^:]+):(.+)$/.exec(id);
    if (stpEpisode?.[1] !== undefined && stpEpisode[2] !== undefined) {
      return `stp:${opaqueShowId("stp", stpEpisode[1])}:${stpEpisode[2]}`;
    }
    return id;
  };

  for (const tableName of ["folderVisitsV2", "pins"] as const) {
    const rows = await table(tableName).toArray();
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const oldId = text(row.id);
      if (oldId === undefined) continue;
      const newId = migrateSyntheticId(oldId);
      if (newId === oldId) continue;
      deleteKeys.push([row.userEmail, oldId]);
      nextRows.push({ ...row, id: newId });
    }
    if (deleteKeys.length > 0) {
      await table(tableName).bulkDelete(deleteKeys);
      await table(tableName).bulkPut(nextRows);
    }
  }

  // kv player session / queue
  {
    const rows = await table("kv").toArray();
    const nextRows: Row[] = [];
    for (const row of rows) {
      const key = text(row.key) ?? "";
      const value = row.value;
      const updated = rewritePersistedValue(key, value, migrateTrack);
      if (!hasChanged(value, updated)) continue;
      nextRows.push({ ...row, value: updated });
    }
    if (nextRows.length > 0) await table("kv").bulkPut(nextRows);
  }

  // localStorage session (best effort; may be absent in a worker realm)
  try {
    const storage = getLocalStorage();
    if (storage !== null) {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key !== null && key.startsWith("drplay_last_session")) keys.push(key);
      }
      for (const key of keys) {
        const raw = storage.getItem(key);
        if (raw === null) continue;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!isRecord(parsed)) continue;
          const updated = rewritePersistedValue(key, parsed, migrateTrack);
          if (!hasChanged(parsed, updated)) continue;
          storage.setItem(key, JSON.stringify(updated));
        } catch {
          // Corrupt session is ignored here; normal reader reports it.
        }
      }
    }
  } catch {
    // No localStorage in this realm.
  }
}

type LegacyShowKind = "stp" | "hhpanda";

interface LegacyShowRef {
  kind: LegacyShowKind;
  oldSlug: string;
}

type ShowIdLookup = (ref: LegacyShowRef) => string | undefined;

const LEGACY_IMPORT_BATCH_SIZE = 200;
const FOLDER_ID_KEYS = new Set(["id", "rootId", "currentFolderId", "folderId", "parentId"]);

function legacyShowKey(kind: LegacyShowKind, oldSlug: string): string {
  return `${kind}:${oldSlug}`;
}

function parseLegacyShowFolderId(id: string): LegacyShowRef | null {
  if (id.startsWith("stp-show:")) {
    const oldSlug = id.slice("stp-show:".length);
    return oldSlug === "" || oldSlug.startsWith("vs2_")
      ? null
      : { kind: "stp", oldSlug };
  }
  if (id.startsWith("hhpanda-show:")) {
    const oldSlug = id.slice("hhpanda-show:".length);
    return oldSlug === "" || oldSlug.startsWith("vs1_")
      ? null
      : { kind: "hhpanda", oldSlug };
  }
  return null;
}

function parseLegacyEpisodeShowRef(id: string): LegacyShowRef | null {
  const match = /^stp:([^:]+):(.+)$/.exec(id);
  if (match?.[1] === undefined || match[1].startsWith("vs2_")) return null;
  return { kind: "stp", oldSlug: match[1] };
}

function isPersistedTrackKey(key: string): boolean {
  return key.includes("drplay_queue") || key.includes("drplay_last_session");
}

function isNavStateKey(key: string): boolean {
  return key === "drplay_nav_state" || key.startsWith("drplay_nav_state::");
}

function isTrackLikeObject(value: Row): boolean {
  return (
    "stp" in value ||
    "hhpanda" in value ||
    typeof value.source === "string" ||
    typeof value.streamUrl === "string"
  );
}

function collectLegacyShowRefs(
  value: unknown,
  add: (ref: LegacyShowRef) => void,
  seen: Set<object> = new Set(),
): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectLegacyShowRefs(entry, add, seen);
    return;
  }
  if (!isRecord(value) || seen.has(value)) return;
  seen.add(value);
  const stp = isRecord(value.stp) ? value.stp : undefined;
  const stpSlug = stp !== undefined ? text(stp.slug) : undefined;
  if (stpSlug !== undefined && !stpSlug.startsWith("vs2_")) {
    add({ kind: "stp", oldSlug: stpSlug });
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "stp") continue;
    if (typeof entry === "string" && FOLDER_ID_KEYS.has(key)) {
      const ref =
        parseLegacyShowFolderId(entry) ?? parseLegacyEpisodeShowRef(entry);
      if (ref !== null) add(ref);
    } else if (typeof entry === "object" && entry !== null) {
      collectLegacyShowRefs(entry, add, seen);
    }
  }
  seen.delete(value);
}

function mapSyntheticId(
  original: string,
  ref: LegacyShowRef,
  mappedId: string,
): string {
  if (original.startsWith("stp-show:")) return `stp-show:${mappedId}`;
  if (original.startsWith("hhpanda-show:")) return `hhpanda-show:${mappedId}`;
  if (original.startsWith(`stp:${ref.oldSlug}:`)) {
    return `stp:${mappedId}:${original.slice(`stp:${ref.oldSlug}:`.length)}`;
  }
  return original;
}

function rewriteLegacyRefs(
  value: unknown,
  idFor: ShowIdLookup,
  seen: Set<object> = new Set(),
): { value: unknown; changed: boolean; failed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    let failed = false;
    const next: unknown[] = [];
    for (const entry of value) {
      const result = rewriteLegacyRefs(entry, idFor, seen);
      if (result.changed) changed = true;
      if (result.failed) failed = true;
      next.push(result.value);
    }
    return { value: changed ? next : value, changed, failed };
  }
  if (!isRecord(value) || seen.has(value)) {
    return { value, changed: false, failed: false };
  }
  seen.add(value);
  const next: Row = { ...value };
  let changed = false;
  let failed = false;

  const stp = isRecord(value.stp) ? value.stp : undefined;
  const stpSlug = stp !== undefined ? text(stp.slug) : undefined;
  if (stpSlug !== undefined && !stpSlug.startsWith("vs2_")) {
    const mapped = idFor({ kind: "stp", oldSlug: stpSlug });
    if (mapped !== undefined) {
      const nextStp: Row = { ...stp, slug: mapped };
      delete nextStp.poster;
      delete nextStp.url;
      next.stp = nextStp;
      if (
        typeof next.id === "string" &&
        next.id.startsWith(`stp:${stpSlug}:`)
      ) {
        next.id = `stp:${mapped}:${next.id.slice(`stp:${stpSlug}:`.length)}`;
      }
      if (next.sourceUnavailable === true) delete next.sourceUnavailable;
      changed = true;
    } else {
      failed = true;
    }
  }

  for (const [key, entry] of Object.entries(value)) {
    if (key === "stp") continue;
    if (typeof entry === "string") {
      if (!FOLDER_ID_KEYS.has(key)) continue;
      const ref =
        parseLegacyShowFolderId(entry) ?? parseLegacyEpisodeShowRef(entry);
      if (ref === null) continue;
      const mapped = idFor(ref);
      if (mapped === undefined) {
        failed = true;
        continue;
      }
      const rewritten = mapSyntheticId(entry, ref, mapped);
      if (rewritten !== entry) {
        next[key] = rewritten;
        changed = true;
      }
    } else if (typeof entry === "object" && entry !== null) {
      const result = rewriteLegacyRefs(entry, idFor, seen);
      if (result.changed) {
        next[key] = result.value;
        changed = true;
      }
      if (result.failed) failed = true;
    }
  }

  if (failed && isTrackLikeObject(next) && next.sourceUnavailable !== true) {
    next.sourceUnavailable = true;
    changed = true;
  }
  seen.delete(value);
  return { value: changed ? next : value, changed, failed };
}

async function resolveLegacyShowIds(
  refs: Map<string, LegacyShowRef>,
): Promise<Map<string, string>> {
  const idMap = new Map<string, string>();
  const entries = Array.from(refs.entries());
  for (let index = 0; index < entries.length; index += LEGACY_IMPORT_BATCH_SIZE) {
    const chunk = entries.slice(index, index + LEGACY_IMPORT_BATCH_SIZE);
    const records: LegacyRecord[] = chunk.map(([, ref]) => ({
      kind: ref.kind === "stp" ? "stp_show" : "hhpanda_show",
      oldSlug: ref.oldSlug,
    }));
    const results = await invokeLegacyImport(records);
    if (results === null) break;
    results.forEach((result, resultIndex) => {
      const entry = chunk[resultIndex];
      const id = text(result.id);
      if (entry !== undefined && id !== undefined) {
        idMap.set(entry[0], id);
      }
    });
  }
  return idMap;
}

/**
 * Schema v24 repair: v23 rewrote rows/tracks but missed synthetic IDs still
 * persisted in syncState nav snapshots and localStorage queues, plus any
 * leftovers in folderVisitsV2/pins/kv. Re-resolve old slugs through the Rust
 * registry (deterministic + idempotent) and only rewrite IDs that resolve.
 */
export async function repairLegacySyntheticIds(tx: Transaction): Promise<void> {
  const table = (name: string) => tx.table(name) as unknown as LooseTable;
  const refs = new Map<string, LegacyShowRef>();
  const addRef = (ref: LegacyShowRef): void => {
    if (ref.oldSlug.trim() === "") return;
    refs.set(legacyShowKey(ref.kind, ref.oldSlug), ref);
  };

  const syncRows = await table("syncState").toArray();
  for (const row of syncRows) {
    const key = text(row.key) ?? "";
    if (isNavStateKey(key)) collectLegacyShowRefs(row.value, addRef);
  }

  const visits = await table("folderVisitsV2").toArray();
  for (const row of visits) {
    const id = text(row.id);
    const ref = id !== undefined ? parseLegacyShowFolderId(id) : null;
    if (ref !== null) addRef(ref);
  }

  const pins = await table("pins").toArray();
  for (const row of pins) {
    const id = text(row.id);
    const ref = id !== undefined ? parseLegacyShowFolderId(id) : null;
    if (ref !== null) addRef(ref);
  }

  const kvRows = await table("kv").toArray();
  for (const row of kvRows) {
    const key = text(row.key) ?? "";
    if (isPersistedTrackKey(key)) collectLegacyShowRefs(row.value, addRef);
  }

  const storage = getLocalStorage();
  const localKeys: string[] = [];
  if (storage !== null) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key === null || !isPersistedTrackKey(key)) continue;
      localKeys.push(key);
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        collectLegacyShowRefs(parsed, addRef);
      } catch {
        // Corrupt persisted state is ignored here; its normal reader handles it.
      }
    }
  }

  const idMap = await resolveLegacyShowIds(refs);
  const idFor: ShowIdLookup = (ref) =>
    idMap.get(legacyShowKey(ref.kind, ref.oldSlug));

  // syncState nav snapshots (including nested history ids).
  const syncUpdates: Row[] = [];
  for (const row of syncRows) {
    const key = text(row.key) ?? "";
    if (!isNavStateKey(key)) continue;
    const result = rewriteLegacyRefs(row.value, idFor);
    if (result.changed) syncUpdates.push({ ...row, value: result.value });
  }
  if (syncUpdates.length > 0) await table("syncState").bulkPut(syncUpdates);

  // Synthetic folder IDs in visits/pins. Keep the row untouched (and mark it)
  // when the old slug cannot be resolved.
  for (const [tableName, rows] of [
    ["folderVisitsV2", visits],
    ["pins", pins],
  ] as const) {
    const deleteKeys: unknown[] = [];
    const nextRows: Row[] = [];
    for (const row of rows) {
      const oldId = text(row.id);
      if (oldId === undefined) continue;
      const ref = parseLegacyShowFolderId(oldId);
      if (ref === null) continue;
      const mapped = idFor(ref);
      if (mapped === undefined) {
        if (row.unopenable !== true) {
          nextRows.push({ ...row, unopenable: true });
        }
        continue;
      }
      const newId = mapSyntheticId(oldId, ref, mapped);
      if (newId === oldId) continue;
      const next: Row = { ...row, id: newId };
      delete next.unopenable;
      deleteKeys.push([row.userEmail, oldId]);
      nextRows.push(next);
    }
    if (deleteKeys.length > 0) {
      await table(tableName).bulkDelete(deleteKeys);
    }
    if (nextRows.length > 0) {
      await table(tableName).bulkPut(nextRows);
    }
  }

  // Persisted kv queue/session values.
  const kvUpdates: Row[] = [];
  for (const row of kvRows) {
    const key = text(row.key) ?? "";
    if (!isPersistedTrackKey(key)) continue;
    const result = rewriteLegacyRefs(row.value, idFor);
    if (result.changed) kvUpdates.push({ ...row, value: result.value });
  }
  if (kvUpdates.length > 0) await table("kv").bulkPut(kvUpdates);

  // localStorage queue/session snapshots.
  if (storage !== null) {
    for (const key of localKeys) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        const result = rewriteLegacyRefs(parsed, idFor);
        if (result.changed) {
          storage.setItem(key, JSON.stringify(result.value));
        }
      } catch {
        // Corrupt persisted state is ignored here; its normal reader handles it.
      }
    }
  }
}

function sanitizeNavFallbackValue(value: unknown): {
  value: unknown;
  changed: boolean;
} {
  if (!isRecord(value)) return { value, changed: false };
  const next: Row = { ...value };
  let changed = false;
  if (Array.isArray(value.history)) {
    const history = value.history.filter(
      (entry) =>
        !(
          isRecord(entry) &&
          typeof entry.id === "string" &&
          isFallbackStpSyntheticId(entry.id)
        ),
    );
    if (history.length !== value.history.length) {
      next.history = history;
      changed = true;
    }
  }
  if (typeof value.id === "string" && isFallbackStpSyntheticId(value.id)) {
    const history: unknown[] = Array.isArray(next.history)
      ? (next.history as unknown[])
      : [];
    const last = history
      .slice()
      .reverse()
      .find(
        (entry): entry is { id: string; name?: unknown } =>
          isRecord(entry) &&
          typeof entry.id === "string" &&
          !isFallbackStpSyntheticId(entry.id),
      );
    if (last !== undefined) {
      next.id = last.id;
      if (typeof last.name === "string") next.name = last.name;
    } else {
      delete next.id;
      delete next.name;
    }
    changed = true;
  }
  return { value: changed ? next : value, changed };
}

/**
 * Schema v25 repair: v23 may have written FNV fallback ids (`vs2_<16hex>`)
 * when the Rust bridge was unavailable during migration. Those ids are not in
 * the Rust registry and cannot be reversed to a slug, so mark their rows and
 * references unavailable without deleting user data, and strip them from nav
 * snapshots. Canonical `vs2_<24hex>` ids are left untouched.
 */
export async function repairLegacyFallbackIds(tx: Transaction): Promise<void> {
  const table = (name: string) => tx.table(name) as unknown as LooseTable;

  const shows = await table("stpShows").toArray();
  const nextShows: Row[] = [];
  for (const row of shows) {
    const slug = text(row.slug) ?? "";
    if (isFallbackStpShowId(slug) && row.unopenable !== true) {
      nextShows.push({ ...row, unopenable: true });
    }
  }
  if (nextShows.length > 0) await table("stpShows").bulkPut(nextShows);

  const episodes = await table("stpEpisodes").toArray();
  const nextEpisodes: Row[] = [];
  for (const row of episodes) {
    const showSlug = text(row.showSlug) ?? "";
    if (isFallbackStpShowId(showSlug) && row.unopenable !== true) {
      nextEpisodes.push({ ...row, unopenable: true });
    }
  }
  if (nextEpisodes.length > 0) await table("stpEpisodes").bulkPut(nextEpisodes);

  for (const tableName of ["folderVisitsV2", "pins"] as const) {
    const rows = await table(tableName).toArray();
    const nextRows: Row[] = [];
    for (const row of rows) {
      const id = text(row.id) ?? "";
      if (isFallbackStpSyntheticId(id) && row.unopenable !== true) {
        nextRows.push({ ...row, unopenable: true });
      }
    }
    if (nextRows.length > 0) await table(tableName).bulkPut(nextRows);
  }

  const syncRows = await table("syncState").toArray();
  const nextSync: Row[] = [];
  for (const row of syncRows) {
    const key = text(row.key) ?? "";
    if (!isNavStateKey(key)) continue;
    const result = sanitizeNavFallbackValue(row.value);
    if (result.changed) nextSync.push({ ...row, value: result.value });
  }
  if (nextSync.length > 0) await table("syncState").bulkPut(nextSync);

  const recentRows = await table("recentTracksV2").toArray();
  const nextRecent: Row[] = [];
  for (const row of recentRows) {
    const result = markFallbackTracks(row.track);
    if (result.changed) nextRecent.push({ ...row, track: result.value });
  }
  if (nextRecent.length > 0) await table("recentTracksV2").bulkPut(nextRecent);

  const playCountRows = await table("playCountsV2").toArray();
  const nextPlayCounts: Row[] = [];
  for (const row of playCountRows) {
    const result = markFallbackTracks(row.track);
    if (result.changed) nextPlayCounts.push({ ...row, track: result.value });
  }
  if (nextPlayCounts.length > 0) {
    await table("playCountsV2").bulkPut(nextPlayCounts);
  }

  const favoriteRows = await table("favoritesV2").toArray();
  const nextFavorites: Row[] = [];
  for (const row of favoriteRows) {
    const result = markFallbackTracks(row);
    if (result.changed) nextFavorites.push(result.value as Row);
  }
  if (nextFavorites.length > 0) {
    await table("favoritesV2").bulkPut(nextFavorites);
  }

  const playlistRows = await table("playlists").toArray();
  const nextPlaylists: Row[] = [];
  for (const row of playlistRows) {
    if (!Array.isArray(row.tracks)) continue;
    const result = markFallbackTracks(row.tracks);
    if (result.changed) nextPlaylists.push({ ...row, tracks: result.value });
  }
  if (nextPlaylists.length > 0) {
    await table("playlists").bulkPut(nextPlaylists);
  }

  const kvRows = await table("kv").toArray();
  const nextKv: Row[] = [];
  for (const row of kvRows) {
    const key = text(row.key) ?? "";
    if (!isPersistedTrackKey(key)) continue;
    const result = markFallbackTracks(row.value);
    if (result.changed) nextKv.push({ ...row, value: result.value });
  }
  if (nextKv.length > 0) await table("kv").bulkPut(nextKv);

  const storage = getLocalStorage();
  if (storage !== null) {
    for (const key of [...listLocalStorageKeys(storage)]) {
      if (!isPersistedTrackKey(key)) continue;
      const raw = storage.getItem(key);
      if (raw === null) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        const result = markFallbackTracks(parsed);
        if (result.changed) {
          storage.setItem(key, JSON.stringify(result.value));
        }
      } catch {
        // Corrupt persisted queue/session is ignored here; its reader handles it.
      }
    }
  }
}

function listLocalStorageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

function rewritePersistedValue(
  key: string,
  value: unknown,
  migrateTrack: (raw: unknown) => Row | null,
): unknown {
  const isQueue = key.includes("drplay_queue");
  const isSession = key.includes("drplay_last_session");
  if (!isSession && !isQueue) return value;
  if (Array.isArray(value)) {
    if (!isQueue) return value;
    return (value as unknown[]).map((entry) => migrateTrack(entry) ?? entry);
  }
  if (!isRecord(value)) return value;
  if (isQueue && Array.isArray(value.tracks)) {
    return {
      ...value,
      tracks: (value.tracks as unknown[]).map(
        (entry) => migrateTrack(entry) ?? entry,
      ),
    };
  }
  if (isSession && value.track !== undefined) {
    const nextTrack = migrateTrack(value.track) ?? value.track;
    return { ...value, track: nextTrack };
  }
  return value;
}

/** Types re-exported for tests / callers constructing legacy fixtures. */
export type { LegacyRecord, LegacyResult };
