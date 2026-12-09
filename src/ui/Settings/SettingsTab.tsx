import {
  FolderOpen,
  Globe,
  Moon,
  MonitorDown,
  Download,
  Eraser,
  Cloud,
  Tag,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { LanguageDropdown } from "./components/LanguageDropdown";
import { ThemeDropdown } from "./components/ThemeDropdown";
import { CreditsSection } from "./components/CreditsSection";
import { ErrorLogSection } from "./components/ErrorLogSection";
import { CacheManagerModal } from "./components/CacheManagerModal";
import { FallbackEngineSection } from "./components/FallbackEngineSection";
import { ShortcutsSection } from "./components/ShortcutsSection";
import { SkipSegmentsSection } from "./components/SkipSegmentsSection";

import type { ThemeType } from "../../hooks/useTheme";
import { truncatePathMiddle } from "../../utils/truncatePath";
import { useLayoutEffect, useRef, useState } from "react";
import { useDownloadPathSetting } from "./useDownloadPathSetting";
import { VIEW_SCROLL_IDS, useDriveStore } from "../../store/driveStore";
import { useViewScrollScope } from "../../hooks/useViewScrollScope";
import {
  isMetadataFetchEnabled,
  setMetadataFetchEnabled,
} from "../../utils/metadata/settings";

// How long the Settings scroller waits after the last scroll event before
// recording its position. A scroll fires dozens of events per gesture and the
// store only needs the resting position (plus the final one on unmount).
const SETTINGS_SCROLL_DEBOUNCE_MS = 200;

interface SettingsTabProps {
  theme: ThemeType;
  setTheme: (t: ThemeType) => void;
  minimizeToTray: boolean;
  setMinimizeToTray: (minimize: boolean) => void;
  setShowFolderSelection: (val: boolean) => void;
  setShowTrashScreen: (val: boolean) => void;
  /** "unsaved" = local roots applied but the Drive config write failed. */
  configSync: "saved" | "unsaved" | null;
  /** Retry that unconfirmed cloud write WITHOUT re-picking the roots. */
  onRetryConfigSync: () => Promise<void>;
}

export function SettingsTab({
  theme,
  setTheme,
  minimizeToTray,
  setMinimizeToTray,
  setShowFolderSelection,
  setShowTrashScreen,
  configSync,
  onRetryConfigSync,
}: SettingsTabProps) {
  const { t } = useTranslation();
  const [showCacheManager, setShowCacheManager] = useState(false);
  // Truthful busy state for the retry: the button stays disabled until the
  // real promise settles, so a slow Drive cannot be double-submitted.
  const [isRetryingConfigSync, setIsRetryingConfigSync] = useState(false);
  // Local state, localStorage-backed: no prop drilling into App/TabContentRouter
  // for a setting only this tab reads and writes.
  const [metadataFetchEnabled, setMetadataFetchEnabledState] = useState(
    isMetadataFetchEnabled,
  );
  const { downloadPath, isPicking, handlePickDownloadPath } =
    useDownloadPathSetting();

  // --- Tab-switch scroll restore -----------------------------------------
  // TabContentRouter unmounts this tab when the user opens another one (only
  // HomeTab is kept alive), so the `<main>` scroller is recreated at
  // scrollTop 0. Settings has no virtualizer: the plain scrollTop is the whole
  // state, captured from a debounced scroll listener and restored in a LAYOUT
  // effect (before paint, so the tab never flashes at the top).
  //
  // Scope = account + "settings": account B must not resume account A's
  // position.
  const viewScope = useViewScrollScope(VIEW_SCROLL_IDS.settings);
  const setViewScroll = useDriveStore((state) => state.setViewScroll);
  const scrollContainerRef = useRef<HTMLElement>(null);
  const reportTimerRef = useRef<number | null>(null);

  // Restore BEFORE paint. The record is read at effect time (not in a state
  // initializer) so a mount that happens after another tab already wrote it
  // still sees the current value. Reading the store imperatively keeps this
  // out of the render path entirely.
  //
  // A plain scroller has one limitation a virtualizer does not: at this point
  // the browser CLAMPS scrollTop to the height rendered so far, and Settings
  // sections can render after it (async children, expanded log). The restore is
  // therefore re-applied on later commits for as long as the user has not
  // scrolled — see userScrolledRef below — and stops for good at the first real
  // user scroll, so it can never fight the user.
  const userScrolledRef = useRef(false);
  useLayoutEffect(() => {
    const element = scrollContainerRef.current;
    if (element === null) return;
    if (userScrolledRef.current) return;
    const record = useDriveStore.getState().viewScroll[viewScope];
    // The key already encodes the account; the scope check is the same
    // defence the other views apply.
    if (record === undefined || record.scope !== viewScope) return;
    if (record.offset <= 0) return;
    if (element.scrollTop === record.offset) return;
    element.scrollTop = record.offset;
  });

  // Capture: debounced write on scroll, plus a synchronous flush on unmount.
  // The scroll handler reads the element's scrollTop and writes the store —
  // it never calls setState, so scrolling costs zero re-renders.
  useLayoutEffect(() => {
    const element = scrollContainerRef.current;
    if (element === null) return;
    const writePosition = () => {
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
        reportTimerRef.current = null;
      }
      setViewScroll(viewScope, {
        scope: viewScope,
        offset: element.scrollTop,
        // No virtualizer: there are no measured rows to carry over.
        snapshot: [],
      });
    };
    const handleScroll = () => {
      // A scroll the RESTORE itself performed also fires this event; only a
      // value disagreeing with the recorded offset proves the user moved.
      const record = useDriveStore.getState().viewScroll[viewScope];
      if (record !== undefined && element.scrollTop !== record.offset) {
        userScrolledRef.current = true;
      }
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
      }
      reportTimerRef.current = window.setTimeout(
        writePosition,
        SETTINGS_SCROLL_DEBOUNCE_MS,
      );
    };
    element.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", handleScroll);
      // Unmount (the tab switch): carry the final position over. The node is
      // still readable here — cleanups run before React removes it.
      writePosition();
    };
  }, [setViewScroll, viewScope]);

  return (
    <main
      ref={scrollContainerRef}
      className="flex-1 bg-white dark:bg-[#121212] overflow-y-auto px-8 py-10 relative transition-colors duration-300"
    >
      {/* Signature Top Gradient */}
      <div className="absolute top-0 left-0 right-0 h-48 bg-gradient-to-b from-brand-primary/10 to-transparent pointer-events-none" />

      <div className="max-w-3xl mx-auto relative z-10">
        <h1 className="text-3xl font-extrabold text-gray-900 dark:text-white mb-10 tracking-tight">
          {t("settings.title")}
        </h1>

        <div className="space-y-8">
          <div className="flex flex-col gap-2">
            <h2 className="text-sm font-bold text-brand-text uppercase tracking-wider mb-2">
              {t("settings.music_library")}
            </h2>
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Cloud className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.google_drive_folder")}
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  setShowFolderSelection(true);
                }}
                className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2"
              >
                <FolderOpen className="w-4 h-4" />
                {t("settings.change_folder")}
              </button>
            </div>
            {/* Truthful cloud-sync state: the roots ARE applied on this
                device, but Drive was not updated, so the other build/origin
                would still read the old config. Retry re-sends the SAME
                payload — no root re-selection. */}
            {configSync === "unsaved" ? (
              <div
                data-testid="config-sync-unsaved"
                className="flex items-center justify-between gap-3 pb-6"
              >
                <p className="text-sm text-amber-600 dark:text-amber-400">
                  {t("settings.config_sync_unsaved")}
                </p>
                <button
                  data-testid="config-sync-retry"
                  onClick={() => {
                    setIsRetryingConfigSync(true);
                    void (async () => {
                      try {
                        await onRetryConfigSync();
                      } finally {
                        setIsRetryingConfigSync(false);
                      }
                    })();
                  }}
                  disabled={isRetryingConfigSync}
                  className="px-5 py-2.5 rounded-xl text-sm font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                >
                  {t("settings.config_sync_retry")}
                </button>
              </div>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <h2 className="text-sm font-bold text-brand-text uppercase tracking-wider mb-2">
              {t("settings.preferences")}
            </h2>
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Globe className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.language")}
                  </p>
                </div>
              </div>
              <LanguageDropdown />
            </div>

            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Moon className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.theme")}
                  </p>
                </div>
              </div>
              <ThemeDropdown currentTheme={theme} onChange={setTheme} />
            </div>

            {/* Close Behavior Setting */}
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <MonitorDown className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.minimize_to_tray")}
                  </p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <span className="sr-only">
                  {t("settings.minimize_to_tray")}
                </span>
                <input
                  type="checkbox"
                  checked={minimizeToTray}
                  onChange={(e) => {
                    setMinimizeToTray(e.target.checked);
                  }}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary"></div>
              </label>
            </div>

            {/* Download Location Setting */}
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Download className="w-6 h-6 text-brand-text" />
                </div>
                <div className="min-w-0">
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.download_location")}
                  </p>
                  <p
                    title={downloadPath}
                    className="text-sm text-gray-500 dark:text-gray-400 truncate max-w-[280px] sm:max-w-[400px]"
                  >
                    {truncatePathMiddle(downloadPath)}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => {
                    void handlePickDownloadPath();
                  }}
                  disabled={isPicking}
                  className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <FolderOpen className="w-4 h-4" />
                  {t("settings.change_path")}
                </button>
              </div>
            </div>

            {/* Metadata Fetch Setting */}
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Tag className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.metadata_fetch")}
                  </p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <span className="sr-only">{t("settings.metadata_fetch")}</span>
                <input
                  type="checkbox"
                  checked={metadataFetchEnabled}
                  onChange={(e) => {
                    setMetadataFetchEnabled(e.target.checked);
                    setMetadataFetchEnabledState(e.target.checked);
                  }}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary"></div>
              </label>
            </div>

            {/* Playback-behaviour preference: it sits with the other one-row
                preferences (above the shortcuts list, which owns the bulk of
                the block) so the collapsed page reads as a list of options
                followed by one long table. */}
            <SkipSegmentsSection />

            <ShortcutsSection />
          </div>

          {/* Data Management */}
          <div className="flex flex-col gap-2">
            <h2 className="text-sm font-bold text-brand-text uppercase tracking-wider mb-2">
              {t("settings.data_management")}
            </h2>
            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Trash2 className="w-6 h-6 text-brand-text" />
                </div>
                <div className="max-w-[320px]">
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.trash")}
                  </p>
                </div>
              </div>

              <button
                onClick={() => {
                  setShowTrashScreen(true);
                }}
                className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent"
              >
                {t("settings.open_trash")}
              </button>
            </div>

            <div className="flex items-center justify-between pt-4 pb-6">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Eraser className="w-6 h-6 text-brand-text" />
                </div>
                <div className="max-w-[320px]">
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.clear_cache")}
                  </p>
                </div>
              </div>

              <button
                onClick={() => {
                  setShowCacheManager(true);
                }}
                className="px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent"
              >
                {t("settings.clear_cache_btn")}
              </button>
            </div>
          </div>

          <FallbackEngineSection />

          <CreditsSection />

          <ErrorLogSection />
        </div>

        <CacheManagerModal
          open={showCacheManager}
          onClose={() => {
            setShowCacheManager(false);
          }}
        />
      </div>
    </main>
  );
}
