import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import i18n from "../i18n";
import { captureError } from "../utils/errorLog";
import { showInfoToast } from "../utils/simpleToast";

/**
 * Mirrors `TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT` in
 * `src-tauri/src/telegram/mod.rs`; the backend emits at most once per
 * `upload_premium_speedup_notify_period`.
 */
export const TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT =
  "telegram_premium_limit_notice";

const LOGGER_SOURCE = "telegramPremiumNotice";
const PREMIUM_NOTICE_TOAST_DURATION_MS = 6000;

interface TelegramPremiumLimitNoticePayload {
  retryAfterSecs: number;
  periodSecs: number;
}

function readPositiveSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.ceil(value);
}

function parsePayload(raw: unknown): TelegramPremiumLimitNoticePayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const retryAfterSecs = readPositiveSeconds(record.retryAfterSecs);
  const periodSecs = readPositiveSeconds(record.periodSecs);
  if (retryAfterSecs === null || periodSecs === null) return null;
  return { retryAfterSecs, periodSecs };
}

/**
 * Shows a non-error notice when a free Telegram account hits Telegram's
 * premium-only download speed limit. Playback keeps going; the notice tells
 * the user when downloads resume and how long Telegram's limit period is.
 */
export function useTelegramPremiumNotice(): void {
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    const reportFailure = (label: string, error: unknown): void => {
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        message: `${label}: ${error instanceof Error ? error.message : "unknown"}`,
      });
    };

    const stopListeningSafely = (stop: UnlistenFn): void => {
      try {
        // The declared UnlistenFn returns void, but Tauri's runtime handle is
        // async; Promise.resolve catches a rejecting teardown.
        const maybeAsyncStop: () => unknown = stop;
        Promise.resolve(maybeAsyncStop()).catch((error: unknown) => {
          reportFailure("unlisten-failed", error);
        });
      } catch (error: unknown) {
        reportFailure("unlisten-failed", error);
      }
    };

    void listen<unknown>(TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT, (event) => {
      const payload = parsePayload(event.payload);
      if (payload === null) {
        void captureError({
          level: "warn",
          source: LOGGER_SOURCE,
          message: "telegram-premium-notice-invalid-payload",
        });
        return;
      }
      showInfoToast(
        i18n.t("telegram.premium_limit_notice", {
          seconds: payload.retryAfterSecs,
          period: payload.periodSecs,
        }),
        { duration: PREMIUM_NOTICE_TOAST_DURATION_MS },
      );
    })
      .then((stopListening) => {
        if (disposed) {
          stopListeningSafely(stopListening);
          return;
        }
        unlisten = stopListening;
      })
      .catch((error: unknown) => {
        reportFailure("listen-failed", error);
      });

    return () => {
      disposed = true;
      const stopListening = unlisten;
      if (stopListening !== undefined) stopListeningSafely(stopListening);
    };
  }, []);
}
