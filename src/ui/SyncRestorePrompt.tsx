/**
 * "You already have synced data — restore it?" prompt.
 *
 * It is the first screen a REINSTALLED app shows after sign-in, and it exists
 * because sync is opt-in per installation: a fresh install has the switch OFF, so
 * without this prompt the user's settings, history and playlists would sit in the
 * cloud while the app looks empty, and the only way back would be to find the
 * toggle in Settings.
 *
 * ── Why the dialog waits for a probe ──────────────────────────────────────
 * Asking on every fresh install (or before the account is even known) would be
 * noise for a user who never synced. `probeCloudForRestore` answers "does this
 * account hold ANY document?" with read-only GETs, and only a `found` opens the
 * dialog. `empty` and `failure` both stay silent and record nothing, so the next
 * launch simply asks again.
 *
 * ── Why the answer is stored per account and per install ──────────────────
 * `readRestoreAnswer` / `writeRestoreAnswer` keep the answer in the machine-only
 * bookkeeping (`utils/sync/syncState`), never in a synced document: the question
 * is "has THIS install already asked me", and syncing "later" from another device
 * would silence the prompt exactly where it is needed.
 *
 * The two answers are the two states the feature already has: "Sync" turns the
 * master switch on and runs the SAME engine cycle as the Settings button (no new
 * merge logic lives here), "Later" leaves sync off and remembers the choice.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { captureError } from "../utils/errorLog";
import { useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "../utils/storageKeys";
import { probeCloudForRestore } from "../utils/sync/syncRestore";
import { isSyncEnabled, setSyncEnabled } from "../utils/sync/syncSettings";
import { runCycle } from "../utils/sync/syncRunner";
import { readRestoreAnswer, writeRestoreAnswer } from "../utils/sync/syncState";

const LOG_SOURCE = "sync/restore-prompt";

/**
 * Reading time for the dialog copy, not a security measure: both buttons stay
 * inert (and show the remaining seconds) until it reaches zero.
 */
export const SYNC_RESTORE_COUNTDOWN_SECONDS = 5;

interface RestoreCandidate {
  /** The account the probe ran for; the dialog is only valid for it. */
  email: string;
  /** Newest cloud stamp, or null when no document carried a usable one. */
  latestUpdatedAt: string | null;
}

export interface SyncRestorePromptProps {
  /** Google access token of the signed-in session. */
  token: string | null;
  /** True only on the main screen, after auth + root folder are resolved. */
  visible: boolean;
}

export function SyncRestorePrompt({ token, visible }: SyncRestorePromptProps) {
  const { t } = useTranslation();
  const email = getCurrentUserEmail();
  const activeAccountId = useActiveAccountId();
  // "default" is the signed-out sentinel, not an account: asking it about cloud
  // data would be a question nobody can answer. R2 restore is Google-only.
  const isRealAccount =
    email !== "" &&
    email !== DEFAULT_USER_EMAIL &&
    !isTelegramAccountId(activeAccountId);

  const [candidate, setCandidate] = useState<RestoreCandidate | null>(null);
  const [isWorking, setIsWorking] = useState(false);

  /**
   * Email this component already probed for, so a development StrictMode double
   * mount (or any re-render) cannot ask the same question twice.
   */
  const probedEmailRef = useRef<string | null>(null);
  /** Set false by the cleanup; a probe that resolves after unmount is dropped. */
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A pending candidate belongs to ONE account and to the main screen: logging
  // out, switching account or opening the trash must not leave the dialog up.
  // Adjusted during render (React "adjusting state during render") instead of in
  // an effect, where a synchronous setState would trip react-hooks.
  if (
    candidate !== null &&
    (!visible || token === null || candidate.email !== email)
  ) {
    setCandidate(null);
  }

  useEffect(() => {
    if (!visible || token === null || !isRealAccount) return;
    // Sync already on: the account is restoring itself, nothing to offer.
    if (isSyncEnabled()) return;
    // This installation already answered for this account.
    if (readRestoreAnswer(email) !== null) return;
    if (probedEmailRef.current === email) return;
    probedEmailRef.current = email;

    void probeCloudForRestore(token)
      .then((probe) => {
        if (!mountedRef.current) return;
        // Only real data opens the dialog; a failure is retried next launch.
        if (probe.status !== "found") return;
        setCandidate({ email, latestUpdatedAt: probe.latestUpdatedAt });
      })
      .catch((err: unknown) => {
        // The probe is documented never to reject; a rejection here would
        // otherwise surface as an unhandled rejection on the boot path.
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `restore-probe-failed: error=${
            err instanceof Error ? err.name : "unknown"
          }`,
        });
      });
  }, [email, isRealAccount, token, visible]);

  /** "Sync": switch the feature on, then run the existing engine cycle. */
  async function handleConfirm(): Promise<void> {
    if (candidate === null) return;
    const targetEmail = candidate.email;
    setIsWorking(true);
    // Order matters: `runCycle` no-ops while the master switch is off, so the
    // switch has to be on before the very first cycle of this installation.
    setSyncEnabled(true);
    writeRestoreAnswer(targetEmail, "sync");
    try {
      // The engine records its own outcome in the shared sync status (exactly
      // like "Sync now"), so no extra toast is invented here.
      await runCycle("both", token);
    } finally {
      if (mountedRef.current) {
        setIsWorking(false);
        setCandidate(null);
      }
    }
  }

  /** "Later" (and Escape/backdrop/Close once the countdown is over). */
  function handleLater(): void {
    if (candidate === null) return;
    writeRestoreAnswer(candidate.email, "later");
    setCandidate(null);
  }

  if (candidate === null) return null;

  const iso = candidate.latestUpdatedAt;
  // Same rendering as the "Last sync" row in Settings, including the fallback
  // for a document whose stamp is absent or unparsable.
  const time =
    iso === null || Number.isNaN(Date.parse(iso))
      ? t("sync_restore.unknown_time")
      : new Date(iso).toLocaleString();

  return (
    <ConfirmDialog
      isOpen={true}
      title={t("sync_restore.title")}
      body={t("sync_restore.body", { email: candidate.email, time })}
      confirmLabel={t("sync_restore.confirm")}
      cancelLabel={t("sync_restore.later")}
      onClose={handleLater}
      onConfirm={() => {
        void handleConfirm();
      }}
      isOperating={isWorking}
      countdownSeconds={SYNC_RESTORE_COUNTDOWN_SECONDS}
    />
  );
}
