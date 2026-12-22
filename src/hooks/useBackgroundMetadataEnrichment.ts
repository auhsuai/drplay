import { useEffect, useState } from "react";
import { db } from "../db/db";
import { captureError } from "../utils/errorLog";
import { getTrackMetadata } from "../utils/metadata";
import {
  BACKGROUND_METADATA_START_DELAY_MS,
  runBackgroundMetadataEnrichment,
  selectBackgroundEnrichmentCandidates,
} from "../utils/metadata/backgroundScheduler";
import { metadataRowPrefix } from "../utils/metadata/cacheKeys";
import { isNetworkCooldownActive } from "../utils/metadata/cooldown";
import { identityFromFile } from "../utils/metadata/identity";
import {
  isMetadataFetchEnabled,
  subscribeMetadataFetchEnabled,
} from "../utils/metadata/settings";
import { isDriveCircuitOpen } from "../utils/driveRangeTokenizer";
import { useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";

const BACKGROUND_MODULE = "metadataBackground";

function errorLabel(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}

export interface UseBackgroundMetadataEnrichmentOptions {
  token?: string | null | undefined;
  enabled?: boolean | undefined;
}

/**
 * Low-priority background sweep that enriches library files missing/stale
 * metadata (missing row, legacy row, changed size/md5/modifiedTime, expired
 * TTL). It starts after an idle delay, runs one file at a time with the
 * "background" range priority, yields to viewport/playback reads, respects the
 * metadata toggle/cooldown/circuit breaker, and cancels on unmount, account
 * change or token change.
 */
export function useBackgroundMetadataEnrichment({
  token,
  enabled = true,
}: UseBackgroundMetadataEnrichmentOptions): void {
  const accountId = useActiveAccountId();
  const [toggleTick, setToggleTick] = useState(0);

  useEffect(
    () =>
      subscribeMetadataFetchEnabled(() => {
        setToggleTick((tick) => tick + 1);
      }),
    [],
  );

  useEffect(() => {
    if (!enabled || !token) return;
    if (typeof indexedDB === "undefined") return;
    if (isTelegramAccountId(accountId)) return;
    if (!isMetadataFetchEnabled()) return;

    let cancelled = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async (): Promise<void> => {
      try {
        const [files, metadataRows] = await Promise.all([
          db.files.where("userEmail").equals(accountId).toArray(),
          db.metadataCache
            .where("key")
            .startsWith(metadataRowPrefix(accountId))
            .toArray(),
        ]);
        if (cancelled || controller.signal.aborted) return;
        if (!isMetadataFetchEnabled()) return;
        const candidates = selectBackgroundEnrichmentCandidates({
          files,
          metadataRows,
          ownerEmail: accountId,
        });
        if (candidates.length === 0) return;
        await runBackgroundMetadataEnrichment(candidates, {
          signal: controller.signal,
          isEnabled: () => !cancelled && isMetadataFetchEnabled(),
          isCooldownActive: (fileId) =>
            isNetworkCooldownActive(fileId, Date.now()),
          isCircuitOpen: () => isDriveCircuitOpen(),
          fetchMetadata: async (candidate, signal) => {
            const identity = identityFromFile(candidate);
            // The scheduler already filtered fresh rows; forceNetwork makes a
            // changed/legacy row re-read instead of serving its stale cache.
            await getTrackMetadata(
              candidate.fileId,
              token,
              candidate.size,
              candidate.name,
              signal,
              true,
              "background",
              identity,
            );
          },
          onError: (fileId, error: unknown) => {
            void captureError({
              level: "warn",
              source: BACKGROUND_MODULE,
              message: `background-enrich-failed (fileId=${fileId}): ${errorLabel(error)}`,
            });
          },
        });
      } catch (error: unknown) {
        if (cancelled) return;
        void captureError({
          level: "warn",
          source: BACKGROUND_MODULE,
          message: `background-load-failed:${errorLabel(error)}`,
        });
      }
    };

    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, BACKGROUND_METADATA_START_DELAY_MS);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    };
  }, [accountId, token, enabled, toggleTick]);
}
