import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "../utils/errorLog";
import { hydrateOverrides } from "../player/commands/shortcuts/activeOverrides";
import { ensureVideoHostAcquired } from "../lib/videoHost";
import { saveMinimizeToTrayState } from "../appUiState";
import type { useAppBootstrap } from "./useAppBootstrap";

type AppBootstrap = ReturnType<typeof useAppBootstrap>;

export type AppLifecycleInput = Pick<
  AppBootstrap,
  "setAppRootFolderRef" | "setAppRootFolder" | "minimizeToTray"
>;

export function useAppLifecycle({
  setAppRootFolderRef,
  setAppRootFolder,
  minimizeToTray,
}: AppLifecycleInput): void {
  useEffect(() => {
    setAppRootFolderRef.current = setAppRootFolder;
  }, [setAppRootFolder, setAppRootFolderRef]);

  // Ordering contract (Slice 2): mpv reads `--wid` only at spawn, so the
  // native video host must exist before the FIRST `mpv_spawn`. Acquiring on
  // the app-startup path — not lazily on first video play — is what makes that
  // true: the host exists even in a session that never plays video, and the
  // engine's own await in startEngine is then a memoized no-op. Fire-and-forget
  // because a missing host degrades to mpv's own window, never to a failed boot.
  useEffect(() => {
    void ensureVideoHostAcquired();
    // One-shot hydrate of the stored chord overrides: the keydown resolver is a
    // plain module function that reads the snapshot synchronously, so it must be
    // populated before the first chord arrives, not on first Settings visit.
    // Idempotent and StrictMode-safe (a flag is set before the read), therefore
    // safe to call unconditionally on mount.
    hydrateOverrides();
  }, []);

  useEffect(() => {
    saveMinimizeToTrayState(minimizeToTray);
    invoke("update_minimize_to_tray", { minimize: minimizeToTray }).catch(
      (e: unknown) =>
        void captureError({
          source: "App",
          message: `minimize-to-tray-failed: ${e instanceof Error ? e.message : String(e)}`,
          kind: "minimize-to-tray-failed",
        }),
    );
  }, [minimizeToTray]);
}
