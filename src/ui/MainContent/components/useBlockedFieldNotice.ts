import { useCallback, useEffect, useRef, useState } from "react";

/** Material snackbar default: the blocked-field notice holds for 4 s. */
export const BLOCKED_FIELD_NOTICE_MS = 4000;

export interface BlockedFieldNoticeController {
  readonly blockedNotice: boolean;
  readonly notifyBlocked: () => void;
}

/**
 * Temporary notice that replaces the inline error line for exactly 4 s when
 * the user tries to start a new filter field while an error is unresolved.
 * Repeating the attempt restarts the timer; changing or clearing the error
 * identity resets it; unmount clears the timer.
 */
export function useBlockedFieldNotice(
  errorKey: string,
): BlockedFieldNoticeController {
  const [active, setActive] = useState<{
    readonly key: string;
    readonly tick: number;
  } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // A notice belongs to ONE error identity. Adjusted during render (same
  // pattern as SyncRestorePrompt) instead of an effect setState.
  if (active !== null && active.key !== errorKey) {
    setActive(null);
  }

  useEffect(() => {
    clearTimer();
  }, [clearTimer, errorKey]);

  useEffect(() => clearTimer, [clearTimer]);

  const notifyBlocked = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setActive(null);
    }, BLOCKED_FIELD_NOTICE_MS);
    setActive((previous) => ({
      key: errorKey,
      tick: (previous?.tick ?? 0) + 1,
    }));
  }, [clearTimer, errorKey]);

  const blockedNotice =
    active !== null && errorKey !== "" && active.key === errorKey;
  return { blockedNotice, notifyBlocked };
}
