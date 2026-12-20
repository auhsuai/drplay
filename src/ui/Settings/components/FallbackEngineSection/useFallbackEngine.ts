import { useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import { captureError } from "../../../../utils/errorLog";
import {
  ERROR_TOAST_MS,
  FALLBACK_ENGINE_SECTION,
  INSTALL_COMMAND,
  MPV_FALLBACK_CHANGED_EVENT,
  MPV_FALLBACK_PROGRESS_EVENT,
  STATUS_COMMAND,
  SUCCESS_TOAST_MS,
  UNKNOWN_ERROR_CODE,
} from "./constants";
import { describeValue, parseProgress, parseStatus, parseWireError } from "./model";
import type {
  FallbackProgress,
  FallbackStatus,
  FallbackStatusDtoWire,
  WireError,
} from "./types";

export function useFallbackEngine(t: TFunction) {
  // null = "checking": the initial read is in flight. Initializing to
  // notInstalled would flash "Download" over a machine that already has it.
  const [status, setStatus] = useState<FallbackStatus | null>(null);
  const [statusError, setStatusError] = useState<WireError | null>(null);
  const [installError, setInstallError] = useState<WireError | null>(null);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<FallbackProgress | null>(null);
  // Synchronous re-entrancy guard: `installing` only flips after React
  // flushes, so two clicks in one tick would otherwise reach
  // Rust twice (the second rejection would be "already_in_progress").
  const installingRef = useRef(false);
  // Guards the initial status read: a reply that lands after unmount must not
  // touch state (React would warn and the section is gone anyway).
  const mountedRef = useRef(true);
  // Monotonic generation of the settled state. Any authoritative transition
  // (an install result, an install/remove announcement from Rust) bumps it, and
  // a status READ may only apply the generation it started under.
  //
  // Why: the initial read is fired on mount and can still be in flight when an
  // install finishes. Its reply describes the PRE-install disk, so applying it
  // late would replace "installed" with "Not installed · Download" — the row
  // would flip back seconds after a successful download.
  const statusGenerationRef = useRef(0);
  // True once a settled status has been applied for the current install cycle.
  // From then until the next install starts, a progress event must never make
  // the row look busy again (`progress` outranks `status` when rendering, so a
  // late "downloading" frame would hide a perfectly settled install).
  const settledRef = useRef(false);

  /**
   * Applies a settled status as the current truth: bumps the generation, so
   * every status read already in flight is invalidated.
   */
  const applySettledStatus = useCallback((parsed: FallbackStatus) => {
    if (!mountedRef.current) return;
    statusGenerationRef.current += 1;
    settledRef.current = true;
    setStatus(parsed);
    setStatusError(null);
  }, []);

  const applyStatus = useCallback(
    (payload: unknown, generation: number) => {
      if (!mountedRef.current) return;
      // Stale: a newer settled state landed while this read was in flight.
      if (generation !== statusGenerationRef.current) return;
      // An install owns the row while it runs; its command result is the only
      // authority. Letting a read land here would render the pre-install state
      // underneath the progress line.
      if (installingRef.current) return;
      const parsed = parseStatus(payload);
      if (parsed === null) {
        const malformed: WireError = {
          code: UNKNOWN_ERROR_CODE,
          raw: `unexpected ${STATUS_COMMAND} payload`,
        };
        setStatusError(malformed);
        void captureError({
          level: "warn",
          source: FALLBACK_ENGINE_SECTION,
          message: `load-fallback-status-failed: ${malformed.raw}`,
        });
        return;
      }
      applySettledStatus(parsed);
    },
    [applySettledStatus],
  );

  const reportStatusFailure = useCallback(
    (error: unknown, generation: number) => {
      if (!mountedRef.current) return;
      // A failure from a superseded read must not surface over newer state.
      if (generation !== statusGenerationRef.current) return;
      if (installingRef.current) return;
      const wireError = parseWireError(error);
      // Inline only: a read failure is not an install failure, and a toast here
      // would fire on every Settings visit with a broken backend.
      setStatusError(wireError);
      void captureError({
        level: "warn",
        source: FALLBACK_ENGINE_SECTION,
        message: `load-fallback-status-failed: ${wireError.raw}`,
      });
    },
    [],
  );

  const loadStatus = useCallback((): Promise<void> => {
    // Capture BEFORE the await: this is the generation this reply describes.
    const generation = statusGenerationRef.current;
    return invoke(STATUS_COMMAND).then(
      (payload: unknown) => {
        applyStatus(payload, generation);
      },
      (error: unknown) => {
        reportStatusFailure(error, generation);
      },
    );
  }, [applyStatus, reportStatusFailure]);

  // Same shape as CacheManagerModal's size fetch: the read starts in the
  // effect body and only touches state from its callback, and a late reply is
  // dropped after unmount.
  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    return () => {
      mountedRef.current = false;
    };
  }, [loadStatus]);

  // Install progress. Two guards, and both matter:
  //  * `installingRef` — only an install this section started may drive the row.
  //  * `settledRef`    — once the status is settled, a late frame (the download
  //    stream can deliver one after the command resolved) must not resurrect
  //    "Downloading…" over the installed facts. It is only cleared when the
  //    NEXT install starts.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<FallbackProgress>(MPV_FALLBACK_PROGRESS_EVENT, (event) => {
      if (!installingRef.current) return;
      if (settledRef.current) return;
      const parsed = parseProgress(event.payload);
      if (parsed !== null) setProgress(parsed);
    })
      .then((stopListening) => {
        // `listen` resolves asynchronously; the effect may already be gone.
        if (disposed) {
          stopListening();
          return;
        }
        unlisten = stopListening;
      })
      .catch((error: unknown) => {
        void captureError({
          level: "warn",
          source: FALLBACK_ENGINE_SECTION,
          message: `listen-fallback-progress-failed: ${describeValue(error)}`,
        });
      });

    return () => {
      disposed = true;
      const stopListening = unlisten;
      if (stopListening === undefined) return;
      const reportUnlistenFailure = (error: unknown): void => {
        void captureError({
          level: "warn",
          source: FALLBACK_ENGINE_SECTION,
          message: `unlisten-fallback-progress-failed: ${describeValue(error)}`,
        });
      };
      try {
        // The declared UnlistenFn returns void, but a stubbed/overridden
        // implementation may return a promise. Typing the local as
        // `() => unknown` (a widening assignment, so no cast) plus
        // Promise.resolve lets both shapes be caught, so a teardown failure can
        // never surface as an unhandled rejection.
        const maybeAsyncUnlisten: () => unknown = stopListening;
        const result: unknown = maybeAsyncUnlisten();
        Promise.resolve(result).catch(reportUnlistenFailure);
      } catch (error: unknown) {
        reportUnlistenFailure(error);
      }
    };
  }, []);

  // Settled change announcements from Rust (install or removal anywhere in the
  // app — the cache dialog removes this engine too). Same teardown discipline
  // as the progress listener above.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<FallbackStatusDtoWire>(MPV_FALLBACK_CHANGED_EVENT, (event) => {
      if (!mountedRef.current) return;
      // An install in flight owns the row: its own command result is newer than
      // whatever announcement arrives while it runs.
      if (installingRef.current) return;
      const parsed = parseStatus(event.payload);
      if (parsed === null) {
        // Unparseable payload: re-read rather than guess. Cheap, and a drift in
        // the wire shape must never leave a stale row.
        void loadStatus();
        return;
      }
      applySettledStatus(parsed);
    })
      .then((stopListening) => {
        if (disposed) {
          stopListening();
          return;
        }
        unlisten = stopListening;
      })
      .catch((error: unknown) => {
        void captureError({
          level: "warn",
          source: FALLBACK_ENGINE_SECTION,
          message: `listen-fallback-changed-failed: ${describeValue(error)}`,
        });
      });

    return () => {
      disposed = true;
      const stopListening = unlisten;
      if (stopListening === undefined) return;
      const reportUnlistenFailure = (error: unknown): void => {
        void captureError({
          level: "warn",
          source: FALLBACK_ENGINE_SECTION,
          message: `unlisten-fallback-changed-failed: ${describeValue(error)}`,
        });
      };
      try {
        const maybeAsyncUnlisten: () => unknown = stopListening;
        const result: unknown = maybeAsyncUnlisten();
        Promise.resolve(result).catch(reportUnlistenFailure);
      } catch (error: unknown) {
        reportUnlistenFailure(error);
      }
    };
  }, [applySettledStatus, loadStatus]);

  const runInstall = useCallback(async () => {
    if (installingRef.current) return;
    installingRef.current = true;
    // A new install cycle: progress events are welcome again until this one
    // settles.
    settledRef.current = false;
    setInstalling(true);
    setInstallError(null);
    setProgress(null);
    try {
      const payload: unknown = await invoke(INSTALL_COMMAND);
      // The command re-queries the settled status itself, so its return value
      // is authoritative — never derive "installed" from the event stream.
      const parsed = parseStatus(payload);
      if (parsed === null) {
        const malformed: WireError = {
          code: UNKNOWN_ERROR_CODE,
          raw: `unexpected ${INSTALL_COMMAND} payload`,
        };
        setInstallError(malformed);
        await captureError({
          level: "error",
          source: FALLBACK_ENGINE_SECTION,
          message: `install-fallback-failed: ${malformed.raw}`,
        });
        showErrorToast(t("settings.playback_components.error_toast"), {
          duration: ERROR_TOAST_MS,
        });
        return;
      }
      // Settle BEFORE the toast: `applySettledStatus` marks the generation, so
      // any late progress frame or in-flight status read is dropped from here on.
      applySettledStatus(parsed);
      showSuccessToast(t("settings.playback_components.success_toast"), {
        duration: SUCCESS_TOAST_MS,
      });
    } catch (error: unknown) {
      const wireError = parseWireError(error);
      // The installed facts (if any) stay on screen: a failed UPDATE must not
      // erase the fact that a working fallback engine is already on disk.
      setInstallError(wireError);
      await captureError({
        level: "error",
        source: FALLBACK_ENGINE_SECTION,
        message: `install-fallback-failed: ${wireError.raw}`,
      });
      showErrorToast(t("settings.playback_components.error_toast"), {
        duration: ERROR_TOAST_MS,
      });
    } finally {
      // Order matters: clear the in-flight refs first, then the progress state,
      // so no guard window exists in which a queued frame is both accepted and
      // rendered. The ref is only released here, after the status settled (or
      // the install failed), which is what makes the `settledRef` gate hold.
      installingRef.current = false;
      setInstalling(false);
      setProgress(null);
    }
  }, [applySettledStatus, t]);

  const percent = progress?.percent ?? null;
  const determinate = percent !== null;
  const error = installError ?? statusError;
  const unavailableReason =
    status !== null && status.engine === "unavailable"
      ? status.unavailableReason
      : undefined;
  const actionLabel =
    status !== null && status.stage !== "notInstalled"
      ? t("settings.playback_components.button_reinstall")
      : t("settings.playback_components.button_download");

  return {
    status,
    statusError,
    setStatusError,
    installing,
    progress,
    loadStatus,
    runInstall,
    percent,
    determinate,
    error,
    unavailableReason,
    actionLabel,
  };
}
