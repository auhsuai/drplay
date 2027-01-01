import { useCallback, useEffect, useRef, useState } from "react";
import type { ParseKeys } from "i18next";
import { useTranslation } from "react-i18next";

// Wait until a background refresh settles before announcing its outcome, so a
// quick refresh never interrupts the screen reader with a stale "updated".
export const LIST_UPDATE_ANNOUNCE_DEBOUNCE_MS = 800;

/**
 * Debounced polite announcement for the list: starts are silent, only a
 * settled background refresh/search announces "updated" or the error copy.
 */
export function useListLiveAnnouncement({
  busy,
  errorKey,
  updatedKey,
}: {
  busy: boolean;
  errorKey: ParseKeys | null;
  updatedKey: ParseKeys;
}): string {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  const wasBusyRef = useRef(busy);
  const prevErrorRef = useRef<ParseKeys | null>(errorKey);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAnnouncedRef = useRef("");
  const tRef = useRef(t);

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const clearPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPending();
    };
  }, [clearPending]);

  useEffect(() => {
    const wasBusy = wasBusyRef.current;
    const prevError = prevErrorRef.current;
    wasBusyRef.current = busy;
    prevErrorRef.current = errorKey;
    if (busy) {
      clearPending();
      return;
    }
    const justFinished = wasBusy;
    const newError = errorKey !== null && errorKey !== prevError;
    if (!justFinished && !newError) return;
    clearPending();
    const key = errorKey ?? updatedKey;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const next = tRef.current(key);
      if (lastAnnouncedRef.current === next) {
        // Clear first so an identical repeated outcome still changes the live
        // region text and gets announced again.
        setMessage("");
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          lastAnnouncedRef.current = next;
          setMessage(next);
        }, 50);
        return;
      }
      lastAnnouncedRef.current = next;
      setMessage(next);
    }, LIST_UPDATE_ANNOUNCE_DEBOUNCE_MS);
  }, [busy, errorKey, updatedKey, clearPending]);

  return message;
}
