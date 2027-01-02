import { useEffect, useRef } from "react";
import i18next from "i18next";
import { AudioController } from "../../lib/AudioController";
import { isForeignTrackEvent } from "../../lib/audioNativeEvents";
import { usePlayerStore } from "../../store/playerStore";
import { captureError } from "../../utils/errorLog";
import { sportsMatchSources } from "../../utils/sportsApi";
import {
  buildSportsSourceTrack,
  closeSportsPlaybackStream,
  resolveSportsPlaybackSource,
  sportsPlaybackErrorCode,
  sportsStreamHealth,
} from "../../utils/sportsPlayback";
import {
  SPORTS_BUFFER_STALL_MS,
  SPORTS_MANUAL_SWITCH_EVENT,
  SPORTS_RECOVERY_TICK_MS,
  SPORTS_SEGMENT_FAILURE_THRESHOLD,
  SPORTS_SEGMENT_HEALTH_POLL_MS,
  SPORTS_TIME_STALL_MS,
  canAutoSwitchSportsSource,
  getSportsTriedSourceNames,
  hasReResolvedSportsSource,
  markSportsSourceReResolved,
  markSportsSourceTried,
  pickNextGreenSportsSource,
  recordSportsAutoSwitch,
  sportsRecoveryBackoffMs,
  sportsSourceIdentity,
} from "../../utils/sportsRecovery";
import { isSportsTrack } from "../../utils/sportsRoot";
import { applySportsStreamTrack } from "../../utils/sportsSourceSwitch";
import {
  buildAutoSwitchToastMessage,
  type SportsTranslate,
} from "../../utils/sportsPlaybackNotice";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";

const LOG_SOURCE = "sportsRecovery";

type SportsRecoveryMessageKey =
  "sports.playback.auto_switch_paused" | "sports.playback.all_sources_failed";

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Live sports recovery (Slice C3): watches the three death signals
 * (sustained paused-for-cache, 10s stalled time-pos, repeated upstream
 * segment failures), re-resolves the current source once, then switches to
 * the next green source with bounded backoff and at most 3 automatic
 * switches per 5 minutes. Manual switches cancel any pending automatic work.
 */
export function useSportsRecovery(): void {
  const currentTrack = usePlayerStore((state) => state.currentTrack);
  const active =
    currentTrack !== null &&
    isSportsTrack(currentTrack) &&
    currentTrack.sports !== undefined &&
    currentTrack.streamUrl.trim() !== "";
  const trackId = active ? currentTrack.id : null;
  const matchId = active ? (currentTrack.sports?.matchId ?? null) : null;
  const sourceId = active ? (currentTrack.sports?.sourceId ?? null) : null;
  const streamUrl = active ? currentTrack.streamUrl : null;
  const key =
    trackId !== null &&
    matchId !== null &&
    sourceId !== null &&
    streamUrl !== null
      ? `${trackId}|${matchId}|${sourceId}|${streamUrl}`
      : null;

  // Deferred grace-close: StrictMode's setupâ†’cleanupâ†’setup must not close the
  // live session; the matching setup cancels the pending same-URL close.
  const pendingCloseRef = useRef<{
    url: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  useEffect(() => {
    if (streamUrl === null) return;
    const pending = pendingCloseRef.current;
    if (pending !== null && pending.url === streamUrl) {
      clearTimeout(pending.timer);
      pendingCloseRef.current = null;
    }
    return () => {
      const existing = pendingCloseRef.current;
      if (existing !== null) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        if (pendingCloseRef.current?.timer === timer) {
          pendingCloseRef.current = null;
        }
        void closeSportsPlaybackStream(streamUrl);
      }, 0);
      pendingCloseRef.current = { url: streamUrl, timer };
    };
  }, [streamUrl]);

  useEffect(() => {
    if (key === null) return;
    const baseTrack = usePlayerStore.getState().currentTrack;
    if (baseTrack === null || baseTrack.sports === undefined) return;
    const audio = AudioController.getInstance();
    const baseMatchId = baseTrack.sports.matchId;
    const baseSourceId = baseTrack.sports.sourceId;
    const baseSourceName = baseTrack.sports.sourceName;
    const baseTrackId = baseTrack.id;
    const baseStreamUrl = baseTrack.streamUrl;
    // A fresh stream starts with no PDT-derived delay until the relay reports one.
    usePlayerStore.getState().setSportsLiveLatencyMs(null);

    const flags = {
      disposed: false,
      completed: false,
      failed: false,
      manualHold: false,
    };
    let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let bufferTimer: ReturnType<typeof setTimeout> | null = null;
    let bufferStalledSince: number | null = null;
    let healthInFlight = false;
    let inFlight = false;
    let abort: AbortController | null = null;
    let attempts = 0;
    let lastTime: number | null = null;
    let lastProgressAt = Date.now();

    const isStopped = (): boolean =>
      flags.disposed || flags.completed || flags.failed;
    const isHalted = (): boolean => isStopped() || flags.manualHold;

    const isStillBase = (): boolean => {
      const cur = usePlayerStore.getState().currentTrack;
      if (cur === null) return false;
      const sports = cur.sports;
      return (
        cur.id === baseTrackId &&
        cur.streamUrl === baseStreamUrl &&
        sports !== undefined &&
        sports.matchId === baseMatchId &&
        sports.sourceId === baseSourceId
      );
    };

    const clearRecoveryTimer = (): void => {
      if (recoveryTimer !== null) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
      }
    };

    const failAll = (messageKey: SportsRecoveryMessageKey): void => {
      if (isStopped()) return;
      flags.failed = true;
      clearRecoveryTimer();
      const message = i18next.t(messageKey);
      usePlayerStore.getState().setErrorInfo({
        code: "sports_stream_error",
        message,
        sportsMatchId: baseMatchId,
      });
      showErrorToast(message);
    };

    const runRescue = async (): Promise<void> => {
      if (isStopped() || !isStillBase()) return;
      const controller = new AbortController();
      abort = controller;
      inFlight = true;
      const signal = controller.signal;
      const isAborted = (): boolean => controller.signal.aborted;
      try {
        if (!hasReResolvedSportsSource(baseMatchId, baseSourceId)) {
          markSportsSourceReResolved(baseMatchId, baseSourceId);
          try {
            const resolved = await resolveSportsPlaybackSource(baseTrack, {
              signal,
            });
            if (isStopped() || isAborted() || !isStillBase()) {
              void closeSportsPlaybackStream(resolved.url);
              return;
            }
            applySportsStreamTrack(baseTrack, {
              ...baseTrack,
              streamUrl: resolved.url,
            });
            flags.completed = true;
            return;
          } catch (error: unknown) {
            if (isStopped() || isAborted()) return;
            logWarn(
              `sports-reresolve-failed:${sportsPlaybackErrorCode(error)}`,
            );
          }
        }

        while (!isStopped() && !isAborted() && isStillBase()) {
          if (!canAutoSwitchSportsSource(baseMatchId, Date.now())) {
            failAll("sports.playback.auto_switch_paused");
            return;
          }
          let list;
          try {
            list = await sportsMatchSources(baseMatchId);
          } catch (error: unknown) {
            if (isStopped() || isAborted()) return;
            logWarn(
              `sports-auto-sources-failed:${sportsPlaybackErrorCode(error)}`,
            );
            failAll("sports.playback.all_sources_failed");
            return;
          }
          if (isStopped() || isAborted() || !isStillBase()) {
            return;
          }
          if (!canAutoSwitchSportsSource(baseMatchId, Date.now())) {
            failAll("sports.playback.auto_switch_paused");
            return;
          }
          markSportsSourceTried(baseMatchId, baseSourceName);
          const currentInList = list.sources.find(
            (source) =>
              source.id === baseSourceId ||
              sportsSourceIdentity(source) ===
                sportsSourceIdentity({ name: baseSourceName }),
          );
          const next = pickNextGreenSportsSource(
            list.sources,
            {
              id: baseSourceId,
              name: baseSourceName,
              language:
                currentInList?.language ?? baseTrack.sports?.language ?? null,
            },
            getSportsTriedSourceNames(baseMatchId),
          );
          if (next === null) {
            failAll("sports.playback.all_sources_failed");
            return;
          }
          const waited = await abortableDelay(
            sportsRecoveryBackoffMs(attempts++),
            signal,
          );
          if (!waited || isStopped() || !isStillBase()) {
            return;
          }
          markSportsSourceTried(baseMatchId, next.name);
          recordSportsAutoSwitch(baseMatchId, Date.now());
          const latencyMs = usePlayerStore.getState().sportsLiveLatencyMs;
          const translate = i18next.t.bind(
            i18next,
          ) as unknown as SportsTranslate;
          const toastMessage = buildAutoSwitchToastMessage(translate, {
            from: baseSourceName,
            to: next.name,
            latencyMs,
          });
          showInfoToast(toastMessage);
          const candidate = buildSportsSourceTrack(baseTrack, next);
          try {
            const resolved = await resolveSportsPlaybackSource(candidate, {
              signal,
            });
            if (isStopped() || isAborted() || !isStillBase()) {
              void closeSportsPlaybackStream(resolved.url);
              return;
            }
            applySportsStreamTrack(baseTrack, {
              ...candidate,
              streamUrl: resolved.url,
            });
            usePlayerStore.getState().setSportsLastSwitch({
              from: baseSourceName,
              to: next.name,
              at: Date.now(),
            });
            flags.completed = true;
            return;
          } catch (error: unknown) {
            if (isStopped() || isAborted()) return;
            logWarn(
              `sports-auto-switch-failed:${sportsPlaybackErrorCode(error)}`,
            );
          }
        }
      } finally {
        if (abort === controller) abort = null;
        inFlight = false;
      }
    };

    const triggerDeath = (): void => {
      if (isHalted() || inFlight) return;
      if (recoveryTimer !== null) return;
      if (!isStillBase()) return;
      if (!usePlayerStore.getState().isPlaying) return;
      const delayMs = sportsRecoveryBackoffMs(attempts++);
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        void runRescue();
      }, delayMs);
    };

    const unsubBuffering = audio.on(
      "buffering",
      ({ isBuffering, ...identity }) => {
        if (isStopped()) return;
        if (
          isForeignTrackEvent(
            identity,
            usePlayerStore.getState().currentTrack?.id,
          )
        ) {
          return;
        }
        if (!isBuffering) {
          bufferStalledSince = null;
          if (bufferTimer !== null) {
            clearTimeout(bufferTimer);
            bufferTimer = null;
          }
          return;
        }
        if (bufferStalledSince !== null) return;
        bufferStalledSince = Date.now();
        bufferTimer = setTimeout(() => {
          bufferTimer = null;
          if (isStopped() || bufferStalledSince === null) {
            return;
          }
          triggerDeath();
        }, SPORTS_BUFFER_STALL_MS);
      },
    );

    const unsubTime = audio.on("timeupdate", ({ currentTime, ...identity }) => {
      if (isStopped()) return;
      if (
        isForeignTrackEvent(
          identity,
          usePlayerStore.getState().currentTrack?.id,
        )
      ) {
        return;
      }
      if (!Number.isFinite(currentTime)) return;
      if (lastTime === null || Math.abs(currentTime - lastTime) >= 0.05) {
        lastTime = currentTime;
        lastProgressAt = Date.now();
      }
    });

    const tickTimer = setInterval(() => {
      if (isStopped()) return;
      if (!usePlayerStore.getState().isPlaying) {
        lastProgressAt = Date.now();
        return;
      }
      if (Date.now() - lastProgressAt >= SPORTS_TIME_STALL_MS) {
        triggerDeath();
      }
    }, SPORTS_RECOVERY_TICK_MS);

    const pollHealth = (): void => {
      if (isStopped() || healthInFlight) return;
      healthInFlight = true;
      void sportsStreamHealth(baseStreamUrl)
        .then((health) => {
          healthInFlight = false;
          if (isStopped()) return;
          usePlayerStore
            .getState()
            .setSportsLiveLatencyMs(health.liveLatencyMs);
          if (
            health.active &&
            health.consecutiveFailures >= SPORTS_SEGMENT_FAILURE_THRESHOLD
          ) {
            triggerDeath();
          }
        })
        .catch(() => {
          // sportsStreamHealth already logged the classified failure (no URL).
          healthInFlight = false;
        });
    };
    const healthTimer = setInterval(pollHealth, SPORTS_SEGMENT_HEALTH_POLL_MS);

    const onManualSwitch = (event: Event): void => {
      const matchId =
        (event as CustomEvent<{ matchId?: string | null }>).detail.matchId ??
        null;
      if (matchId !== null && matchId !== baseMatchId) {
        return;
      }
      flags.manualHold = true;
      clearRecoveryTimer();
      if (bufferTimer !== null) {
        clearTimeout(bufferTimer);
        bufferTimer = null;
      }
      bufferStalledSince = null;
      if (abort !== null) abort.abort();
      attempts = 0;
    };
    window.addEventListener(SPORTS_MANUAL_SWITCH_EVENT, onManualSwitch);

    return () => {
      flags.disposed = true;
      clearRecoveryTimer();
      if (bufferTimer !== null) clearTimeout(bufferTimer);
      clearInterval(tickTimer);
      clearInterval(healthTimer);
      window.removeEventListener(SPORTS_MANUAL_SWITCH_EVENT, onManualSwitch);
      unsubBuffering();
      unsubTime();
      if (abort !== null) abort.abort();
      usePlayerStore.getState().setSportsLiveLatencyMs(null);
    };
  }, [key]);
}
