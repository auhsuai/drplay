import type { SyncDocKind } from "../syncClient";
import type { SyncPart, SyncResultKind } from "../syncState";

export const LOG_SOURCE = "sync/engine";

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

export interface PartContext {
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

export interface PartResult {
  readonly outcome: PartOutcome;
  readonly status: SyncResultKind;
}

export interface RowPartConfig<TDoc extends { updatedAt: string }> {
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
