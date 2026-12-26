import {
  FolderOpen,
  Globe,
  Keyboard,
  Moon,
  MonitorDown,
  Eraser,
  Cloud,
  PlayCircle,
  Tag,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { AccountConnectionsSection } from "./components/AccountConnectionsSection";
import type { AccountConnectionsSectionProps } from "./components/AccountConnectionsSection";
import { LanguageDropdown } from "./components/LanguageDropdown";
import { ThemeDropdown } from "./components/ThemeDropdown";
import { CreditsSection } from "./components/CreditsSection";
import { ErrorLogSection } from "./components/ErrorLogSection";
import { CacheManagerModal } from "./components/CacheManagerModal";
import { FallbackEngineSection } from "./components/FallbackEngineSection";
import { ShortcutsSection } from "./components/ShortcutsSection";
import { SkipSegmentsSection } from "./components/SkipSegmentsSection";
import { UploadSettingsSection } from "./components/UploadSettingsSection";
import { WatchBarSection } from "./components/WatchBarSection";
import { SyncSection } from "./components/SyncSection";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SWITCH_TRACK_CLASS,
  SettingsGroupHeader,
} from "./components/SettingsGroupHeader";

import type { ThemeType } from "../../hooks/useTheme";
import { useState } from "react";
import { useResumePlaybackEnabled } from "../../hooks/useDisplaySettings";
import { setResumePlaybackEnabled } from "../../utils/displaySettings";
import { useKeyboardCardActivationEnabled } from "../../hooks/useKeyboardCardActivation";
import { setKeyboardCardNavigationEnabled } from "../../utils/keyboardCardNavigationSetting";
import {
  isMetadataFetchEnabled,
  setMetadataFetchEnabled,
} from "../../utils/metadata/settings";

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
  /** Injected from App's single useAuth() instance (no duplicate hydrate). */
  onConnectGoogle?:
    AccountConnectionsSectionProps["onConnectGoogle"] | undefined;
  onConnectTelegramSuccess?:
    AccountConnectionsSectionProps["onConnectTelegramSuccess"] | undefined;
  onDisconnectGoogle?:
    AccountConnectionsSectionProps["onDisconnectGoogle"] | undefined;
  onDisconnectTelegram?:
    AccountConnectionsSectionProps["onDisconnectTelegram"] | undefined;
  onSwitchActiveAccount?:
    AccountConnectionsSectionProps["onSwitchActiveAccount"] | undefined;
}

/**
 * The page is one vertical run of twelve topical groups, in the order a user
 * meets them: which accounts are connected, where the music is, how it plays,
 * how its cards look, the app's
 * own appearance, its shortcuts, its transfers, its local data, what leaves the
 * device (sync), its playback engine, the contact links, and finally the error
 * log. Each group is wrapped in `data-settings-group` so the rows can be located
 * by topic instead of by position.
 *
 * Sync sits after "Data & storage" and before the engine: the group above it
 * decides what this machine KEEPS, the one below it decides how files PLAY, and
 * "what this machine PUBLISHES" is the third answer about local state — it is
 * not a fourth storage button, which is why it is a group of its own.
 *
 * About and the error log are two groups, not one: "who to reach" and "what
 * went wrong" share no reader, and the merged "About & error log" heading was
 * the last place on this page where one label described two topics.
 *
 * Groups are separated by SPACE, not by a card: a bordered box around a group
 * would add a second frame under the row tiles, which already read as objects.
 * `space-y-8` is the only divider, and every group carries the same label block
 * (`SettingsGroupHeader`) at the same size.
 */
const GROUP_CLASS = SETTINGS_GROUP_CLASS;

export function SettingsTab({
  theme,
  setTheme,
  minimizeToTray,
  setMinimizeToTray,
  setShowFolderSelection,
  setShowTrashScreen,
  configSync,
  onRetryConfigSync,
  onConnectGoogle,
  onConnectTelegramSuccess,
  onDisconnectGoogle,
  onDisconnectTelegram,
  onSwitchActiveAccount,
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
  // Same contract for the resume preference: storage is the source of truth,
  // the hook follows writes from this or any other window.
  const resumePlaybackEnabled = useResumePlaybackEnabled();
  const keyboardCardNavigationEnabled = useKeyboardCardActivationEnabled();

  return (
    <main className="flex-1 bg-white dark:bg-[#121212] overflow-y-auto px-8 py-10 relative transition-colors duration-300">
      {/* Signature Top Gradient */}
      <div className="absolute top-0 left-0 right-0 h-48 bg-gradient-to-b from-brand-primary/10 to-transparent pointer-events-none" />

      <div className="max-w-3xl mx-auto relative z-10">
        <h1 className="text-3xl font-extrabold text-gray-900 dark:text-white mb-10 tracking-tight">
          {t("settings.title")}
        </h1>

        <div className="space-y-8">
          {/* ---- 1. Accounts & connections ---------------------------------
              Sign-in sources connected to this device and the active library. */}
          <div data-settings-group="account" className={GROUP_CLASS}>
            <AccountConnectionsSection
              onConnectGoogle={onConnectGoogle}
              onConnectTelegramSuccess={onConnectTelegramSuccess}
              onDisconnectGoogle={onDisconnectGoogle}
              onDisconnectTelegram={onDisconnectTelegram}
              onSwitchActiveAccount={onSwitchActiveAccount}
            />
          </div>

          {/* ---- 2. Library ------------------------------------------------
              The roots this device reads, the state of the cloud config write,
              and whether song details are fetched. */}
          <div data-settings-group="library" className={GROUP_CLASS}>
            <SettingsGroupHeader
              title={t("settings.music_library")}
              description={t("settings.music_library_desc")}
            />
            <div className={SETTINGS_ROW_CLASS}>
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Cloud className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.root_folder")}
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
                className="flex items-center justify-between gap-3 px-3"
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

            {/* Metadata Fetch Setting: it decides what the LIBRARY fetch does,
                so it belongs beside the roots rather than with the app's own
                appearance. */}
            <div className={SETTINGS_ROW_CLASS}>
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
                <div className={SWITCH_TRACK_CLASS}></div>
              </label>
            </div>
          </div>

          {/* ---- 2. Playback ----------------------------------------------
              How playback continues, and what the player does with podcast
              segments. */}
          <div data-settings-group="playback" className={GROUP_CLASS}>
            <SettingsGroupHeader
              title={t("settings.playback")}
              description={t("settings.playback_desc")}
            />

            {/* Resume behaviour: the same one-row preference it always was,
                now sitting with the player behaviour it affects. */}
            <div className={SETTINGS_ROW_CLASS}>
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <PlayCircle className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.resume_on_play")}
                  </p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <span className="sr-only">{t("settings.resume_on_play")}</span>
                <input
                  type="checkbox"
                  checked={resumePlaybackEnabled}
                  onChange={(e) => {
                    setResumePlaybackEnabled(e.target.checked);
                  }}
                  className="sr-only peer"
                />
                <div className={SWITCH_TRACK_CLASS}></div>
              </label>
            </div>

            <SkipSegmentsSection />
          </div>

          {/* ---- 3. Song card ---------------------------------------------
              Where the watched-progress bar appears; the section owns its own
              heading and description. */}
          <div data-settings-group="song-card" className={GROUP_CLASS}>
            <WatchBarSection />
          </div>

          {/* ---- 4. Appearance --------------------------------------------- */}
          <div data-settings-group="appearance" className={GROUP_CLASS}>
            <SettingsGroupHeader
              title={t("settings.appearance")}
              description={t("settings.appearance_desc")}
            />

            <div className={SETTINGS_ROW_CLASS}>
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

            <div className={SETTINGS_ROW_CLASS}>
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
            <div className={SETTINGS_ROW_CLASS}>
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
                <div className={SWITCH_TRACK_CLASS}></div>
              </label>
            </div>

            {/* Keyboard navigation on cards/lists */}
            <div className={SETTINGS_ROW_CLASS}>
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                  <Keyboard className="w-6 h-6 text-brand-text" />
                </div>
                <div>
                  <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                    {t("settings.keyboard_card_navigation")}
                  </p>
                  <p
                    id="keyboard-card-navigation-desc"
                    className="text-xs text-gray-500 dark:text-gray-400 mt-0.5"
                  >
                    {t("settings.keyboard_card_navigation_desc")}
                  </p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <span className="sr-only">
                  {t("settings.keyboard_card_navigation")}
                </span>
                <input
                  type="checkbox"
                  checked={keyboardCardNavigationEnabled}
                  aria-describedby="keyboard-card-navigation-desc"
                  onChange={(e) => {
                    setKeyboardCardNavigationEnabled(e.target.checked);
                  }}
                  className="sr-only peer"
                />
                <div className={SWITCH_TRACK_CLASS}></div>
              </label>
            </div>
          </div>

          {/* ---- 5. Shortcuts ---------------------------------------------- */}
          <div data-settings-group="shortcuts" className={GROUP_CLASS}>
            <ShortcutsSection />
          </div>

          {/* ---- 6. Uploads & downloads ------------------------------------ */}
          <div data-settings-group="uploads" className={GROUP_CLASS}>
            <UploadSettingsSection />
          </div>

          {/* ---- 7. Data & storage ----------------------------------------- */}
          <div data-settings-group="data" className={GROUP_CLASS}>
            <SettingsGroupHeader
              title={t("settings.data_management")}
              description={t("settings.data_storage_desc")}
            />
            <div className={SETTINGS_ROW_CLASS}>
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

            <div className={SETTINGS_ROW_CLASS}>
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

          {/* ---- 8. Sync ---------------------------------------------------
              Its own group: "what leaves this device" is a privacy topic, not
              another data-management button. Turned off, the group still shows
              the switch and says plainly that nothing moves. */}
          <div data-settings-group="sync" className={GROUP_CLASS}>
            <SyncSection />
          </div>

          {/* ---- 9. Playback engine ---------------------------------------- */}
          <div data-settings-group="engine" className={GROUP_CLASS}>
            <FallbackEngineSection />
          </div>

          {/* ---- 10. About (contact links) --------------------------------- */}
          <div data-settings-group="about" className={GROUP_CLASS}>
            <SettingsGroupHeader
              title={t("settings.about")}
              description={t("settings.about_desc")}
            />
            <CreditsSection />
          </div>

          {/* ---- 11. Error log ---------------------------------------------
              Its own group: the journal is a diagnostic surface, not a credit,
              and it keeps its own copy/clear row. */}
          <div data-settings-group="error-log" className={GROUP_CLASS}>
            <ErrorLogSection />
          </div>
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
