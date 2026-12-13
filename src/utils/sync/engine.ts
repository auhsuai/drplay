/**
 * ONE sync cycle: read the cloud documents, merge them with this machine's
 * state, write back what the merge decided, and report a per-part outcome.
 *
 * This is the ENGINE only — no React, no timers, no `setInterval`, no UI. Those
 * belong to the hook (slice 5b), which is also the only place allowed to decide
 * WHEN a cycle runs. Keeping the engine imperative means a test can drive an
 * exact sequence of cycles without waiting on a scheduler.
 *
 * ── Pull before push ───────────────────────────────────────────────────────
 * A push without a read is a blind overwrite: it would publish this device's
 * copy of a row the other device edited more recently. Same order as the
 * skip-segment sync (`src/utils/skipSegments/sync.ts`): GET → merge → PUT, and
 * the PUT itself re-reads through `putDocWithCas`, so a write always merges
 * against the revision it is about to replace (and retries once the other
 * device wins the race).
 *
 * ── Direction ──────────────────────────────────────────────────────────────
 * `pull` never PUTs, `push` never applies a remote value locally (it only merges
 * so the write cannot destroy what the other device already has), `both` does
 * the full round. `push` therefore exists for "upload this device's edits now"
 * without letting the cloud rewrite the local UI mid-session.
 *
 * ── A remote that cannot be READ is not an empty remote ────────────────────
 * Every GET failure (401/network/5xx/unparsable body) stops that part BEFORE any
 * merge: merging against `null` would treat "the cloud has rows" as "the cloud
 * has nothing", which is how a sync deletes data. The same rule applies to a
 * document of an UNKNOWN shape (`v: 2`): `./syncDocs` parses it as `null`, and
 * the engine then leaves both sides untouched instead of republishing this
 * machine's copy over a document a newer app version owns.
 *
 * ── Clock ──────────────────────────────────────────────────────────────────
 * Stamps come from `Date.now()`. MDN's High precision timing guide notes `Date`
 * times "are subject to system clock skew or adjustments" and are not
 * monotonically increasing
 * (https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/High_precision_timing),
 * so a stamp may go BACKWARDS mid-session. Nothing here repairs that: the merge
 * rules resolve per key/row with last-write-wins and a tie to the REMOTE copy,
 * so a skewed clock costs one round, never data.
 *
 * The engine deliberately does NOT consult `navigator.onLine` / the `online`
 * event to decide whether to run. MDN calls `navigator.onLine` "inherently
 * unreliable" — a LAN with no internet, a VPN or a firewall can report `true`,
 * and the event only fires when the BROWSER thinks connectivity changed
 * (https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine). The only
 * honest signal is the request itself, so an unreachable Worker surfaces as
 * `offline` from the failed attempt.
 *
 * Nothing here throws: every part is guarded, every failure is classified into
 * `SyncResultKind`, and a lost cycle only leaves the dirty flags for the next
 * one. Logs carry the part/kind and an error NAME — never the token, the
 * account email, or a track/playlist title.
 */

import { captureError } from "../errorLog";
import { getDoc, isSyncWorkerConfigured, putDocWithCas } from "./syncClient";
import type { SyncDocKind, SyncFailureReason } from "./syncClient";
import {
  mergeCollections,
  mergeSettings,
  mergeWatch,
  parseCollectionsDoc,
  parseSettingsDoc,
  parseWatchDoc,
} from "./syncDocs";
import type {
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  SettingsDoc,
} from "./syncDocs";
import {
  applySyncedSettings,
  buildSettingsDoc,
  collectSyncableSettings,
} from "./syncSettings";
import {
  applyCollectionsMerge,
  applyWatchMerge,
  collectCollectionsDoc,
  collectWatchDoc,
  pruneLocalTombstones,
} from "./syncRows";
import {
  EPOCH_ISO,
  clearDirty,
  readDirtyFlags,
  readEtag,
  readSettingsMeta,
  readSettingsSnapshot,
  writeEtag,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "./syncState";
import type { SyncPart, SyncResultKind } from "./syncState";

const LOG_SOURCE = "sync/engine";

/** Which way a cycle is allowed to move data. */
export type SyncDirection = "both" | "pull" | "push";

/**
 * What happened to one part:
 * - `skipped`   — switched off by the caller, nothing was read or written.
 * - `unchanged` — read, and neither side had anything the other lacked.
 * - `pulled`    — local state adopted rows/values from the cloud.
 * - `pushed`    — this machine's edits reached the cloud.
 * - `synced`    — both directions did work in the same cycle.
 * - `failed`    — this part is not in sync; the next cycle retries it.
 */
export type PartOutcome =
  "skipped" | "unchanged" | "pulled" | "pushed" | "synced" | "failed";

export interface SyncRunOptions {
  /** Google access token (never logged, never part of a URL). */
  token: string;
  /** Account the watch/collections rows belong to. */
  email: string;
  direction: SyncDirection;
  /** Per-category switch from `./syncSettings`; `false` means "leave it alone". */
  categories: Record<SyncPart, boolean>;
  /**
   * Set by the ONE cycle that runs while the app is closing.
   *
   * It makes every request `keepalive` (survives the unload) and — because the
   * browser caps such a body at 64 KiB — it also turns on the size gate below:
   * a document that could not possibly be delivered is NOT sent, and stays
   * dirty for the next ordinary cycle instead of being reported as pushed.
   */
  keepalive?: boolean;
}

/**
 * Largest document a `keepalive` cycle may publish, in serialized characters.
 *
 * MDN documents the cap ("the body size for `keepalive` requests is limited to
 * 64 kibibytes",
 * https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive) and
 * the Fetch standard makes an over-quota keepalive request a NETWORK ERROR (§
 * "HTTP-network-or-cache fetch": "if the sum of contentLength and
 * inflightKeepaliveBytes is greater than 64 kibibytes, then return a network
 * error"), i.e. `fetch()` rejects and the bytes never leave the app.
 *
 * 60 000 leaves room under the 64 KiB (65 536) ceiling for the URL, the
 * `Authorization` header and whatever else the same keepalive quota already
 * holds. The margin is deliberately generous: the exact accounting of
 * "body + headers + other inflight keepalive requests" is browser-internal, and
 * a false negative (an oversized PUT that silently fails at unload) is far worse
 * than skipping a push that the next cycle performs anyway.
 */
export const KEEPALIVE_MAX_BYTES = 60_000;

export interface SyncRunOutcome {
  status: SyncResultKind;
  parts: Record<SyncPart, PartOutcome>;
}

interface PartContext {
  readonly token: string;
  readonly email: string;
  readonly direction: SyncDirection;
  /** One timestamp for the whole cycle, so a merge cannot straddle two clocks. */
  readonly nowIso: string;
  readonly nowMs: number;
  readonly dirty: Record<SyncPart, boolean>;
  /** True for the "app is closing" cycle (see `SyncRunOptions.keepalive`). */
  readonly keepalive: boolean;
}

interface PartResult {
  readonly outcome: PartOutcome;
  readonly status: SyncResultKind;
}

function ok(outcome: PartOutcome): PartResult {
  return { outcome, status: "ok" };
}

function failed(status: SyncResultKind): PartResult {
  return { outcome: "failed", status };
}

/**
 * Severity of a cycle status when several parts disagree: the most actionable
 * one wins, because "sign in again" must not be hidden behind "one document had
 * a bad response".
 */
const STATUS_SEVERITY: Readonly<Record<SyncResultKind, number>> = {
  ok: 0,
  conflict: 1,
  error: 2,
  offline: 3,
  unauthorized: 4,
  "not-configured": 5,
};

function worstStatus(a: SyncResultKind, b: SyncResultKind): SyncResultKind {
  return STATUS_SEVERITY[b] > STATUS_SEVERITY[a] ? b : a;
}

/** Map a classified client failure onto the status the UI shows. */
function statusForReason(reason: SyncFailureReason): SyncResultKind {
  switch (reason) {
    case "not-configured":
      return "not-configured";
    case "unauthorized":
      return "unauthorized";
    case "network":
      return "offline";
    case "too-large":
    case "server":
    case "bad-response":
      return "error";
  }
}

/** A parse warning from `./syncDocs`, forwarded to the error log. */
function forwardWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

/** Error name only: a message could quote a title or a URL. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "unknown";
}

/** Sort object keys so two structurally equal documents compare equal. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalize(source[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Compare two documents by CONTENT, ignoring the envelope's `updatedAt`.
 *
 * The envelope is deliberately excluded: every merge stamps the document with
 * the current cycle's `nowIso`, so a byte comparison would report a difference
 * on every single run and turn a converged pair into an endless PUT. What
 * matters for "is there anything to push" is rows/values only.
 */
function sameDocContent(a: object, b: object): boolean {
  const stripEnvelope = (doc: object): Record<string, unknown> => {
    const content: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
      if (key === "updatedAt") continue;
      content[key] = value;
    }
    return content;
  };
  return (
    JSON.stringify(canonicalize(stripEnvelope(a))) ===
    JSON.stringify(canonicalize(stripEnvelope(b)))
  );
}

/** `Record<string, unknown>` → `Record<string, string>`, dropping non-strings. */
function stringRecord(values: Record<string, unknown>): Record<string, string> {
  const strings: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string") strings[key] = value;
  }
  return strings;
}

/** Per-key stamps of a settings document (what the cloud now holds). */
function settingsStamps(doc: SettingsDoc): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const [key, entry] of Object.entries(doc.settings)) {
    stamps[key] = entry.updatedAt;
  }
  return stamps;
}

/**
 * Stamp every local setting for this cycle.
 *
 * There is no setter hook, so the stamp is DERIVED: a key whose live value
 * differs from the last snapshot is "changed now", every other key keeps the
 * stamp this machine recorded earlier or falls back to `EPOCH_ISO` (meaning
 * "never stamped here", i.e. the cloud wins).
 *
 * A brand-new key (present locally, absent from the snapshot) is NOT treated as
 * an edit: on a first sync that would let a fresh install publish its defaults
 * over the account's real preferences. It only becomes an edit once the snapshot
 * holds a previous value to compare against.
 */
function stampSettings(
  localValues: Record<string, unknown>,
  snapshot: Record<string, string>,
  meta: Record<string, string>,
  nowIso: string,
): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const key of Object.keys(localValues)) {
    const previous = snapshot[key];
    const changed = previous !== undefined && previous !== localValues[key];
    stamps[key] = (changed ? nowIso : meta[key]) ?? EPOCH_ISO;
  }
  return stamps;
}

// ─── Push gate ──────────────────────────────────────────────────────────────

/**
 * Serialized size of a document, as `putDoc` will send it.
 *
 * `JSON.stringify` is exactly what the client puts on the wire, so comparing
 * this number against `KEEPALIVE_MAX_BYTES` is comparing the real body. A
 * circular/BigInt document cannot be produced by the collectors, but a size
 * probe must never be the thing that throws inside a cycle.
 */
function serializedSize(doc: unknown): number {
  try {
    // `JSON.stringify` is what `putDoc` sends; an `undefined`/circular document
    // cannot come from a collector, and the catch keeps that a size of 0 rather
    // than a throw in the middle of a cycle.
    return JSON.stringify(doc).length;
  } catch {
    return 0;
  }
}

/**
 * `getDoc` options for a pull: revalidate the cached ETag, and carry the
 * keepalive flag when this is the unload cycle (every request of that cycle must
 * be able to outlive the page, otherwise the cycle only half-happens).
 */
function pullOptions(
  etag: string | null,
  keepalive: boolean,
): { etag?: string; keepalive?: boolean } {
  const options: { etag?: string; keepalive?: boolean } = {};
  if (etag !== null) options.etag = etag;
  if (keepalive) options.keepalive = true;
  return options;
}

/**
 * `putDocWithCas` plus the keepalive size gate.
 *
 * The gate lives INSIDE the merge callback on purpose: that is the only place
 * where the document that would actually be published is known (the callback
 * re-reads the cloud and merges before writing), and answering `null` there is
 * the existing, well-defined way to say "publish nothing" — `putDocWithCas`
 * turns it into `{ status: "unchanged" }`, the part reports `unchanged` and the
 * dirty flag is NOT cleared. That is the whole contract: an unload cycle that
 * cannot deliver a document must not pretend it did.
 */
async function putDocGated<T>(
  kind: SyncDocKind,
  ctx: PartContext,
  merge: (remote: T | null) => T | null,
) {
  // A holder object, not a `let`: TypeScript's control-flow analysis freezes the
  // narrowing of a captured `let` at its initial value, which would make the
  // check below read as unreachable (same trap as `isCancelled` in the hooks).
  const refusal = { refused: false, bytes: 0 };

  const written = await putDocWithCas<T>(
    kind,
    ctx.token,
    (remote) => {
      const doc = merge(remote);
      if (doc === null) return null;
      const bytes = serializedSize(doc);
      if (ctx.keepalive && bytes > KEEPALIVE_MAX_BYTES) {
        refusal.refused = true;
        refusal.bytes = bytes;
        return null;
      }
      return doc;
    },
    ctx.keepalive ? { keepalive: true } : undefined,
  );

  if (refusal.refused) {
    // The size is logged so a persistently oversized document is diagnosable;
    // it is a byte count, never content.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `keepalive-skip-large-doc: kind=${kind} bytes=${String(
        refusal.bytes,
      )}`,
    });
  }
  return written;
}

// ─── Settings part ──────────────────────────────────────────────────────────

/**
 * Settings: last-write-wins PER KEY, remote wins a tie (`./syncDocs`).
 *
 * Never lets an unreadable/unparsable remote document act as an empty one: the
 * part stops before merging, so a bad response can only cost a retry, never a
 * setting.
 */
async function runSettingsPart(ctx: PartContext): Promise<PartResult> {
  const localValues = collectSyncableSettings();
  const snapshot = readSettingsSnapshot();
  const meta = readSettingsMeta();
  // Computed BEFORE a pull rewrites the snapshot: the values a pull applies are
  // the cloud's edits, and re-reading them as "local changed" would echo them
  // straight back as a push.
  const localChanged = Object.keys(localValues).some(
    (key) => snapshot[key] !== localValues[key],
  );
  const stamps = stampSettings(localValues, snapshot, meta, ctx.nowIso);
  const localDoc = buildSettingsDoc(localValues, stamps, ctx.nowIso);

  /**
   * True when this cycle adopted at least one value from the cloud. A 304, a
   * `missing` document and a merge the local side won all leave this false, so
   * the part reports `unchanged` instead of claiming a pull that never happened.
   */
  let adopted = false;

  if (ctx.direction !== "push") {
    const cachedEtag = readEtag("settings");
    const read = await getDoc<unknown>(
      "settings",
      ctx.token,
      pullOptions(cachedEtag, ctx.keepalive),
    );
    if (read.status === "failure") {
      return failed(statusForReason(read.reason));
    }
    // 304: this device already holds this exact revision, nothing to parse.
    if (read.status !== "unchanged") {
      const remoteRaw = read.status === "ok" ? read.data : null;
      let remoteDoc: SettingsDoc | null = null;
      if (remoteRaw !== null) {
        remoteDoc = parseSettingsDoc(remoteRaw, forwardWarn);
        if (remoteDoc === null) {
          // Unknown/foreign shape: neither side may be rewritten from it.
          void captureError({
            level: "warn",
            source: LOG_SOURCE,
            message:
              "sync-pull-skipped: kind=settings reason=remote-doc-unreadable",
          });
          return failed("error");
        }
      }
      const merged = mergeSettings(localDoc, remoteDoc, ctx.nowIso);
      const entries: Record<string, { value: unknown }> = {};
      for (const key of merged.keysToApplyLocally) {
        const entry = merged.doc.settings[key];
        if (entry !== undefined) entries[key] = { value: entry.value };
      }
      applySyncedSettings(entries);
      // The snapshot/stamps describe what this device holds NOW, so the next
      // cycle sees a converged pair (this is the "no setter hook" mechanism).
      writeSettingsSnapshot(stringRecord(collectSyncableSettings()));
      writeSettingsMeta(settingsStamps(merged.doc));
      if (read.status === "ok") writeEtag("settings", read.etag);
      adopted = merged.keysToApplyLocally.length > 0;
    }
  }

  const shouldPush =
    ctx.direction !== "pull" && (ctx.dirty.settings || localChanged);
  if (!shouldPush) return ok(adopted ? "pulled" : "unchanged");

  const written = await putDocGated<unknown>("settings", ctx, (remoteRaw) => {
    const remoteDoc =
      remoteRaw === null ? null : parseSettingsDoc(remoteRaw, forwardWarn);
    // Publish nothing over a document this app cannot read.
    if (remoteDoc === null && remoteRaw !== null) return null;
    const merged = mergeSettings(localDoc, remoteDoc, ctx.nowIso);
    if (remoteDoc !== null && sameDocContent(merged.doc, remoteDoc)) {
      return null;
    }
    return merged.doc;
  });

  if (written.status === "ok") {
    writeEtag("settings", written.etag);
    writeSettingsSnapshot(stringRecord(collectSyncableSettings()));
    writeSettingsMeta(settingsStamps(localDoc));
    clearDirty("settings");
    return ok(adopted ? "synced" : "pushed");
  }
  if (written.status === "unchanged") {
    return ok(adopted ? "pulled" : "unchanged");
  }
  if (written.status === "conflict") {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "sync-push-conflict: kind=settings",
    });
    return failed("conflict");
  }
  return failed(statusForReason(written.reason));
}

// ─── Row parts (history-watch / history-collections) ────────────────────────

interface RowPartConfig<TDoc extends { updatedAt: string }> {
  readonly kind: SyncDocKind;
  readonly part: SyncPart;
  readonly collect: () => Promise<TDoc>;
  readonly parse: (
    raw: unknown,
    onWarn: (message: string) => void,
  ) => TDoc | null;
  /** Pure: merge local + remote, and expose the local writes it decided. */
  readonly merge: (
    local: TDoc,
    remote: TDoc | null,
  ) => {
    readonly doc: TDoc;
    readonly apply: () => Promise<void>;
    /** True when the merge adopted at least one remote row locally. */
    readonly adopted: boolean;
  };
  /** Runs ONLY after an accepted write (collections tombstone pruning). */
  readonly afterPush?: () => Promise<void>;
}

/**
 * The two history documents differ only in which rows they carry, so they share
 * one runner: collect → pull/merge/apply → push-when-there-is-something.
 *
 * The local document is collected ONCE per cycle and reused by the push merge.
 * That keeps the write honest: the document this device publishes is the one it
 * read at the start of the cycle, not a second read that could interleave with a
 * write from the player.
 */
async function runRowPart<TDoc extends { updatedAt: string }>(
  config: RowPartConfig<TDoc>,
  ctx: PartContext,
): Promise<PartResult> {
  const localDoc = await config.collect();
  const cachedEtag = readEtag(config.kind);

  /** True when this cycle adopted rows from the cloud (see `merge().adopted`). */
  let adopted = false;
  /** True when this device's merged document says more than the remote one. */
  let mergeDiffers = false;

  if (ctx.direction !== "push") {
    const read = await getDoc<unknown>(
      config.kind,
      ctx.token,
      pullOptions(cachedEtag, ctx.keepalive),
    );
    if (read.status === "failure") {
      // No merge with an unknown remote: that is how rows get deleted.
      return failed(statusForReason(read.reason));
    }
    // 304: this device already holds this exact revision, nothing to parse.
    if (read.status !== "unchanged") {
      const remoteRaw = read.status === "ok" ? read.data : null;
      let remoteDoc: TDoc | null = null;
      if (remoteRaw !== null) {
        remoteDoc = config.parse(remoteRaw, forwardWarn);
        if (remoteDoc === null) {
          void captureError({
            level: "warn",
            source: LOG_SOURCE,
            message: `sync-pull-skipped: kind=${config.kind} reason=remote-doc-unreadable`,
          });
          return failed("error");
        }
      }
      const merged = config.merge(localDoc, remoteDoc);
      await merged.apply();
      if (read.status === "ok") writeEtag(config.kind, read.etag);
      adopted = merged.adopted;
      mergeDiffers =
        remoteDoc === null || !sameDocContent(merged.doc, remoteDoc);
    }
  }

  const shouldPush =
    ctx.direction === "push" ||
    (ctx.direction === "both" && (ctx.dirty[config.part] || mergeDiffers));
  if (!shouldPush) return ok(adopted ? "pulled" : "unchanged");

  const written = await putDocGated<unknown>(config.kind, ctx, (remoteRaw) => {
    const remoteDoc =
      remoteRaw === null ? null : config.parse(remoteRaw, forwardWarn);
    if (remoteDoc === null && remoteRaw !== null) return null;
    const merged = config.merge(localDoc, remoteDoc);
    if (remoteDoc !== null && sameDocContent(merged.doc, remoteDoc)) {
      return null;
    }
    return merged.doc;
  });

  if (written.status === "ok") {
    writeEtag(config.kind, written.etag);
    // Pruning is safe ONLY here: the cloud now carries these deletions.
    if (config.afterPush !== undefined) await config.afterPush();
    clearDirty(config.part);
    return ok(adopted ? "synced" : "pushed");
  }
  if (written.status === "unchanged") {
    return ok(adopted ? "pulled" : "unchanged");
  }
  if (written.status === "conflict") {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `sync-push-conflict: kind=${config.kind}`,
    });
    return failed("conflict");
  }
  return failed(statusForReason(written.reason));
}

function watchConfig(ctx: PartContext): RowPartConfig<HistoryWatchDoc> {
  return {
    kind: "history-watch",
    part: "history",
    collect: () => collectWatchDoc(ctx.email, ctx.nowIso),
    parse: parseWatchDoc,
    merge: (local, remote) => {
      const merged = mergeWatch(local, remote, ctx.nowIso);
      return {
        doc: merged.doc,
        apply: () => applyWatchMerge(merged, ctx.email),
        adopted:
          merged.recentTracksToWrite.length > 0 ||
          merged.playCountsToWrite.length > 0 ||
          merged.folderVisitsToWrite.length > 0,
      };
    },
  };
}

function collectionsConfig(
  ctx: PartContext,
): RowPartConfig<HistoryCollectionsDoc> {
  return {
    kind: "history-collections",
    part: "collections",
    collect: () => collectCollectionsDoc(ctx.email, ctx.nowIso),
    parse: parseCollectionsDoc,
    merge: (local, remote) => {
      const merged = mergeCollections(local, remote, ctx.nowMs, ctx.nowIso);
      return {
        doc: merged.doc,
        apply: () => applyCollectionsMerge(merged, ctx.email),
        adopted:
          merged.favoritesToWrite.length > 0 ||
          merged.favoritesToDelete.length > 0 ||
          merged.playlistsToWrite.length > 0 ||
          merged.playlistsToDelete.length > 0,
      };
    },
    // A local tombstone may only expire once the other device has it.
    afterPush: () => pruneLocalTombstones(ctx.email, Date.now()),
  };
}

// ─── The cycle ──────────────────────────────────────────────────────────────

/** Guard one part: a bug in a part must not abort the other two. */
async function guarded(
  label: string,
  run: () => Promise<PartResult>,
): Promise<PartResult> {
  try {
    return await run();
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `sync-part-failed: part=${label} error=${errorName(err)}`,
    });
    return failed("error");
  }
}

/**
 * Run one cycle.
 *
 * Returns the aggregated status plus the per-part outcome; it never throws and
 * never writes the status key itself (the caller decides whether a background
 * cycle is worth announcing).
 */
export async function runSyncCycle(
  options: SyncRunOptions,
): Promise<SyncRunOutcome> {
  const parts: Record<SyncPart, PartOutcome> = {
    settings: "skipped",
    history: "skipped",
    collections: "skipped",
  };

  // No Worker origin means no deploy yet: report it once for the whole cycle
  // instead of attempting (and logging) three unconfigured requests.
  if (!isSyncWorkerConfigured()) {
    return { status: "not-configured", parts };
  }

  const nowMs = Date.now();
  const ctx: PartContext = {
    token: options.token,
    email: options.email,
    direction: options.direction,
    nowIso: new Date(nowMs).toISOString(),
    nowMs,
    dirty: readDirtyFlags(),
    keepalive: options.keepalive === true,
  };

  try {
    const results: PartResult[] = [];

    if (options.categories.settings) {
      const result = await guarded("settings", () => runSettingsPart(ctx));
      parts.settings = result.outcome;
      results.push(result);
    }

    if (options.categories.history) {
      const result = await guarded("history", () =>
        runRowPart(watchConfig(ctx), ctx),
      );
      parts.history = result.outcome;
      results.push(result);
    }

    if (options.categories.collections) {
      const result = await guarded("collections", () =>
        runRowPart(collectionsConfig(ctx), ctx),
      );
      parts.collections = result.outcome;
      results.push(result);
    }

    let status: SyncResultKind = "ok";
    for (const result of results) status = worstStatus(status, result.status);
    return { status, parts };
  } catch (err: unknown) {
    // Second safety net (the per-part guards above should catch everything):
    // a cycle never rejects, so an auto-mode timer cannot die on one bad run.
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `sync-cycle-failed: error=${errorName(err)}`,
    });
    return { status: "error", parts };
  }
}
