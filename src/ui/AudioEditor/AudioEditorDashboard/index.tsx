import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  Check,
  Circle,
  CircleCheck,
  CircleX,
  Droplets,
  FolderOpen,
  X,
} from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { OptionDropdown } from "../../components/OptionDropdown";
import {
  ACCENT_CARD_TINT,
  ACCENT_CARD_TINT_HOVER,
} from "../../MainContent/hooks/useHighlightFlash";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import {
  FOLDER_ERROR_I18N_KEYS,
  folderErrorCode,
  formatFolderDisplay,
  formatFolderPathLine,
  parseFolderInput,
  truncateWithEllipsis,
  type FolderErrorCode,
  type FolderFieldMeta,
} from "../../../audioEditor/folderInput";
import { resolveFolderInput } from "../../../audioEditor/folderResolver";
import {
  allowedChannelCounts,
  formatEpisodeFileName,
  normalizeDashboardSettings,
  type BitRateMode,
  type ChannelMode,
  type DashboardSettings,
  type ExportFormat,
  type MismatchHandling,
} from "../../../audioEditor/settings";
import {
  BIT_DEPTH_OPTIONS,
  FLAC_LEVEL_OPTIONS,
  MP3_BIT_RATE_MODE_OPTIONS,
  maxBitrateForChannels,
  minBitrateForFormat,
  mp3QualityOptions,
  sampleRateOptionsForFormat,
} from "../../../audioEditor/exportOptions";
import { SAMPLE_EPISODES } from "../../../audioEditor/sampleProject";
import {
  episodeVisualStatus,
  getEpisodeStatusSnapshot,
  subscribeEpisodeStatus,
  type EpisodeStatusState,
  type EpisodeVisualStatus,
} from "../../../audioEditor/episodeStatus";
import {
  groupEpisodes,
  isSelectableEpisode,
  loadEpisodeCache,
  scanEpisodes,
  type EpisodeDriveFile,
  type EpisodeEntry,
  type EpisodeIssue,
} from "../../../audioEditor/episodeScan";
import { formatEpisodeDuration } from "../durationFormat";
import {
  useEpisodeDuration,
  type EpisodeDurationState,
} from "../useEpisodeDuration";

interface AudioEditorDashboardProps {
  settings: DashboardSettings;
  onChange: (patch: Partial<DashboardSettings>) => void;
  token?: string | null | undefined;
  onOpenEpisode?: (
    entry: EpisodeEntry,
    files: { source: EpisodeDriveFile; dub: EpisodeDriveFile },
  ) => void;
  /** Episode currently loaded in the editor workspace; derived, never persisted. */
  selectedEpisode?: number | null | undefined;
}

function episodeIssueLabel(
  issue: EpisodeEntry["issues"][number],
  t: TFunction,
): string {
  switch (issue) {
    case "missingSource":
      return t("audio_editor_dashboard.issue.missing_source");
    case "missingDub":
      return t("audio_editor_dashboard.issue.missing_dub");
    case "duplicateSource":
      return t("audio_editor_dashboard.issue.duplicate_source");
    case "duplicateDub":
      return t("audio_editor_dashboard.issue.duplicate_dub");
  }
}

type DashboardScanError = "sign_in" | "failed";

function scanErrorLabel(t: TFunction, code: DashboardScanError): string {
  return code === "sign_in"
    ? t("audio_editor_dashboard.scan_sign_in_required")
    : t("audio_editor_dashboard.scan_failed");
}

const EPISODE_ROW_HEIGHT_PX = 56;
const EPISODE_LIST_MAX_HEIGHT_PX = 448;
const EPISODE_LIST_OVERSCAN = 4;
const EPISODE_GRID_CLASS =
  "grid grid-cols-[64px_minmax(0,1fr)_minmax(0,1fr)] gap-3";

interface DashboardEpisodeRow {
  key: string;
  episode: number;
  output: string;
  entry: EpisodeEntry | null;
  sample: { hasSource: boolean; hasDub: boolean } | null;
}

const INPUT_CLASS =
  "w-full rounded-xl border px-3.5 py-2.5 text-sm bg-transparent outline-none transition-colors focus:border-brand-primary";
const SECTION_LABEL_CLASS = "text-xs font-semibold uppercase tracking-wider";
const FIELD_LABEL_CLASS = "text-sm font-medium mb-1.5 block";

const FORMAT_OPTIONS: { value: ExportFormat; label: string }[] = [
  { value: "wav", label: "WAV" },
  { value: "flac", label: "FLAC" },
  { value: "mp3", label: "MP3" },
  { value: "m4a", label: "M4A" },
];

const MISMATCH_OPTIONS: { value: MismatchHandling; label: string }[] = [
  { value: "matchSource", label: "Source → dub" },
  { value: "matchDub", label: "Dub → source" },
  { value: "off", label: "Off" },
];

const CHANNEL_OPTIONS: { value: ChannelMode; label: string }[] = [
  { value: "mono", label: "Mono" },
  { value: "stereo", label: "Stereo" },
  { value: "custom", label: "Custom mapping" },
];

// Per-format audio options follow Audacity 4's Export Audio dialog: WAV/FLAC
// have bit depth (and FLAC compression level 0..8); MP3 has bit rate mode and
// mode-dependent quality; M4A has a kbps quality field.

const DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-3 bg-[#1e1e1e] text-[#f0f5fa] text-sm font-medium rounded-xl px-3.5 py-2.5 hover:bg-[#2a2b2f] transition-all duration-200 w-full justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group border border-[#33383d]";
const DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-2 w-full min-w-44 bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

export function AudioEditorDashboard({
  settings,
  onChange,
  token,
  onOpenEpisode,
  selectedEpisode,
}: AudioEditorDashboardProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const active = useMemo(
    () => normalizeDashboardSettings(settings),
    [settings],
  );
  const isWav = active.format === "wav";
  const isFlac = active.format === "flac";
  const isMp3 = active.format === "mp3";
  const isM4a = active.format === "m4a";
  const isLossless = isWav || isFlac;
  const hasFolders = Boolean(
    settings.sourceFolderId.trim() && settings.dubFolderId.trim(),
  );
  const updateAudio = (patch: Partial<DashboardSettings>) => {
    onChange(normalizeDashboardSettings({ ...active, ...patch }));
  };
  const sampleRateOptions = sampleRateOptionsForFormat(active.format);
  if (!sampleRateOptions.includes(active.sampleRate)) {
    sampleRateOptions.push(active.sampleRate);
  }
  const sampleRateSelectOptions = [...sampleRateOptions]
    .sort((a, b) => a - b)
    .map((rate) => ({ value: String(rate), label: `${String(rate)} Hz` }));
  const outputChannels =
    active.channels === "mono"
      ? 1
      : active.channels === "stereo"
        ? 2
        : active.customChannelCount;
  const statusSnapshot = useSyncExternalStore(
    subscribeEpisodeStatus,
    getEpisodeStatusSnapshot,
  );
  const [realEpisodes, setRealEpisodes] = useState<EpisodeEntry[] | null>(null);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<DashboardScanError | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const aborted = () => controller.signal.aborted;
    const run = async () => {
      await Promise.resolve();
      if (aborted()) return;
      if (!hasFolders) {
        setRealEpisodes(null);
        setScannedAt(null);
        setIsScanning(false);
        setScanError(null);
        return;
      }
      const cached = loadEpisodeCache(
        settings.sourceFolderId,
        settings.dubFolderId,
      );
      if (cached) {
        setRealEpisodes(cached.episodes);
        setScannedAt(cached.scannedAt);
      }
      setScanError(null);
      if (!token) {
        setIsScanning(false);
        if (!cached) {
          setRealEpisodes(null);
          setScanError("sign_in");
        }
        return;
      }
      let sourceFiles: EpisodeDriveFile[] = [];
      let dubFiles: EpisodeDriveFile[] = [];
      setIsScanning(true);
      try {
        const result = await scanEpisodes({
          token,
          sourceFolderId: settings.sourceFolderId,
          dubFolderId: settings.dubFolderId,
          exportFolderId: settings.exportFolderId.trim() || undefined,
          pattern: settings.episodePattern,
          signal: controller.signal,
          onProgress: (partial) => {
            if (aborted()) return;
            if (partial.folder === "source") sourceFiles = partial.files;
            else if (partial.folder === "dub") dubFiles = partial.files;
            else return;
            if (sourceFiles.length > 0 || dubFiles.length > 0) {
              setRealEpisodes(
                groupEpisodes(sourceFiles, dubFiles, settings.episodePattern),
              );
            }
          },
        });
        if (aborted()) return;
        setRealEpisodes(result.episodes);
        setScannedAt(result.scannedAt);
        setIsScanning(false);
      } catch {
        if (aborted()) return;
        setIsScanning(false);
        setScanError("failed");
      }
    };
    void run();
    return () => {
      controller.abort();
    };
  }, [
    hasFolders,
    settings.sourceFolderId,
    settings.dubFolderId,
    settings.exportFolderId,
    settings.episodePattern,
    token,
  ]);

  const episodeRows = useMemo<DashboardEpisodeRow[]>(() => {
    if (!hasFolders) {
      return SAMPLE_EPISODES.map((item) => ({
        key: `sample-${String(item.episode)}`,
        episode: item.episode,
        output: formatEpisodeFileName(settings, item.episode),
        entry: null,
        sample: { hasSource: item.hasSource, hasDub: item.hasDub },
      }));
    }
    return (realEpisodes ?? []).map((entry) => ({
      key: `real-${String(entry.episode)}`,
      episode: entry.episode,
      output: formatEpisodeFileName(settings, entry.episode),
      entry,
      sample: null,
    }));
  }, [hasFolders, realEpisodes, settings]);

  const episodeListRef = useRef<HTMLDivElement | null>(null);
  // eslint-disable-next-line react-hooks/incompatible-library -- useVirtualizer is interior-mutable; React Compiler intentionally skips memoizing this component, so no stale cache can occur (TanStack/virtual#736).
  const episodeVirtualizer = useVirtualizer({
    count: episodeRows.length,
    getScrollElement: () => episodeListRef.current,
    estimateSize: () => EPISODE_ROW_HEIGHT_PX,
    overscan: EPISODE_LIST_OVERSCAN,
    getItemKey: (index) => episodeRows[index]?.key ?? index,
    useFlushSync: false,
  });
  const virtualRows = episodeVirtualizer.getVirtualItems();
  // Before the scroll element has been measured (first paint / no layout),
  // render the leading overscan window so the list is never blank.
  const renderedRows =
    virtualRows.length > 0
      ? virtualRows
      : episodeRows.slice(0, EPISODE_LIST_OVERSCAN + 1).map((row, index) => ({
          key: row.key,
          index,
          start: index * EPISODE_ROW_HEIGHT_PX,
        }));
  const episodeListHeight = episodeRows.length * EPISODE_ROW_HEIGHT_PX;

  return (
    <div
      data-testid="editor-dashboard"
      className="flex-1 min-h-0 overflow-y-auto px-8 py-6"
    >
      <div className="max-w-3xl mx-auto flex flex-col gap-6">
        <h1
          className="text-2xl font-bold"
          style={{ color: colors.textPrimary }}
        >
          Dashboard
        </h1>

        <section className="flex flex-col gap-4">
          <h2
            className={SECTION_LABEL_CLASS}
            style={{ color: colors.textSecondary }}
          >
            Folders
          </h2>
          <div className="grid grid-cols-1 gap-4">
            <FolderField
              id="dashboard-source-folder"
              label="Source folder"
              folderId={settings.sourceFolderId}
              meta={settings.sourceFolderMeta ?? null}
              token={token}
              onCommit={(folderId, meta) => {
                onChange({ sourceFolderId: folderId, sourceFolderMeta: meta });
              }}
            />
            <FolderField
              id="dashboard-dub-folder"
              label="Dub folder"
              folderId={settings.dubFolderId}
              meta={settings.dubFolderMeta ?? null}
              token={token}
              onCommit={(folderId, meta) => {
                onChange({ dubFolderId: folderId, dubFolderMeta: meta });
              }}
            />
            <FolderField
              id="dashboard-export-folder"
              label="Export folder"
              folderId={settings.exportFolderId}
              meta={settings.exportFolderMeta ?? null}
              token={token}
              onCommit={(folderId, meta) => {
                onChange({ exportFolderId: folderId, exportFolderMeta: meta });
              }}
            />
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <h2
            className={SECTION_LABEL_CLASS}
            style={{ color: colors.textSecondary }}
          >
            File name
          </h2>
          <div className="grid grid-cols-[1fr_1fr_140px] gap-3">
            <Field label="Prefix" htmlFor="dashboard-name-prefix">
              <input
                id="dashboard-name-prefix"
                type="text"
                spellCheck={false}
                value={settings.namePrefix}
                onChange={(event) => {
                  onChange({ namePrefix: event.target.value });
                }}
                className={INPUT_CLASS}
                style={{
                  color: colors.textPrimary,
                  borderColor: colors.border,
                }}
              />
            </Field>
            <Field label="Suffix" htmlFor="dashboard-name-suffix">
              <input
                id="dashboard-name-suffix"
                type="text"
                spellCheck={false}
                value={settings.nameSuffix}
                onChange={(event) => {
                  onChange({ nameSuffix: event.target.value });
                }}
                className={INPUT_CLASS}
                style={{
                  color: colors.textPrimary,
                  borderColor: colors.border,
                }}
              />
            </Field>
            <Field label="Extension" htmlFor="dashboard-name-extension">
              <input
                id="dashboard-name-extension"
                type="text"
                spellCheck={false}
                value={settings.fileExtension}
                onChange={(event) => {
                  onChange({ fileExtension: event.target.value });
                }}
                className={INPUT_CLASS}
                style={{
                  color: colors.textPrimary,
                  borderColor: colors.border,
                }}
              />
            </Field>
          </div>

          {hasFolders ? (
            <div
              className="flex items-center gap-3 text-xs"
              style={{ color: colors.textSecondary }}
            >
              {isScanning ? <span>Scanning folders…</span> : null}
              {scannedAt ? (
                <span data-testid="episode-last-scanned">
                  Last scanned {new Date(scannedAt).toLocaleTimeString()}
                </span>
              ) : null}
              {scanError ? (
                <span className="text-amber-400">
                  {scanErrorLabel(t, scanError)}
                </span>
              ) : null}
            </div>
          ) : null}
          <div
            className="rounded-xl border overflow-hidden"
            style={{ borderColor: colors.border }}
          >
            <div
              className={`${EPISODE_GRID_CLASS} px-4 py-2 text-xs font-semibold uppercase tracking-wider border-b`}
              style={{
                color: colors.textSecondary,
                borderColor: colors.border,
              }}
            >
              <span>Episode</span>
              <span>Source</span>
              <span>Dub</span>
            </div>
            <div
              ref={episodeListRef}
              data-testid="episode-list-scroll"
              className="overflow-y-auto"
              style={{ maxHeight: EPISODE_LIST_MAX_HEIGHT_PX }}
            >
              <div
                style={{
                  height: episodeListHeight,
                  position: "relative",
                  width: "100%",
                }}
              >
                {renderedRows.map((virtualRow) => {
                  const row = episodeRows[virtualRow.index];
                  if (!row) return null;
                  return (
                    <div
                      key={virtualRow.key}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        height: EPISODE_ROW_HEIGHT_PX,
                        transform: `translateY(${String(virtualRow.start)}px)`,
                      }}
                    >
                      <EpisodeRow
                        row={row}
                        status={
                          statusSnapshot[String(row.episode)] ?? "unopened"
                        }
                        isSelected={selectedEpisode === row.episode}
                        token={token}
                        isLast={virtualRow.index === episodeRows.length - 1}
                        onOpenEpisode={onOpenEpisode}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <h2
            className={SECTION_LABEL_CLASS}
            style={{ color: colors.textSecondary }}
          >
            Format
          </h2>
          <div className="w-56">
            <OptionDropdown
              ariaLabel="Format"
              value={active.format}
              options={FORMAT_OPTIONS}
              onChange={(value) => {
                const format = value as ExportFormat;
                updateAudio({ format, fileExtension: format });
              }}
              triggerClassName={DROPDOWN_TRIGGER_CLASS}
              menuClassName={DROPDOWN_MENU_CLASS}
            />
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <h2
            className={SECTION_LABEL_CLASS}
            style={{ color: colors.textSecondary }}
          >
            Audio
          </h2>
          <div className="grid grid-cols-2 gap-4">
            <OptionField label="Channels">
              <OptionDropdown
                ariaLabel="Channels"
                value={active.channels}
                options={CHANNEL_OPTIONS}
                onChange={(value) => {
                  updateAudio({ channels: value as ChannelMode });
                }}
                triggerClassName={DROPDOWN_TRIGGER_CLASS}
                menuClassName={DROPDOWN_MENU_CLASS}
              />
            </OptionField>
            <OptionField label="Sample rate">
              <OptionDropdown
                ariaLabel="Sample rate"
                value={String(active.sampleRate)}
                options={sampleRateSelectOptions}
                onChange={(value) => {
                  updateAudio({ sampleRate: Number(value) });
                }}
                triggerClassName={DROPDOWN_TRIGGER_CLASS}
                menuClassName={DROPDOWN_MENU_CLASS}
              />
            </OptionField>
            {isLossless ? (
              <OptionField label="Bit depth">
                <OptionDropdown
                  ariaLabel="Bit depth"
                  value={String(active.bitDepth)}
                  options={BIT_DEPTH_OPTIONS[isWav ? "wav" : "flac"]}
                  onChange={(value) => {
                    updateAudio({ bitDepth: Number(value) });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isFlac ? (
              <OptionField label="Level">
                <OptionDropdown
                  ariaLabel="Level"
                  value={String(active.flacLevel)}
                  options={FLAC_LEVEL_OPTIONS}
                  onChange={(value) => {
                    updateAudio({ flacLevel: Number(value) });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isMp3 ? (
              <OptionField label="Bit rate mode">
                <OptionDropdown
                  ariaLabel="Bit rate mode"
                  value={active.bitRateMode}
                  options={MP3_BIT_RATE_MODE_OPTIONS}
                  onChange={(value) => {
                    updateAudio({ bitRateMode: value as BitRateMode });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isMp3 ? (
              <OptionField label="Quality">
                <OptionDropdown
                  ariaLabel="Quality"
                  value={
                    active.bitRateMode === "preset" ||
                    active.bitRateMode === "variable"
                      ? String(active.quality)
                      : String(active.bitrateKbps)
                  }
                  options={mp3QualityOptions(active.bitRateMode)}
                  onChange={(value) => {
                    if (
                      active.bitRateMode === "preset" ||
                      active.bitRateMode === "variable"
                    ) {
                      updateAudio({ quality: Number(value) });
                    } else {
                      updateAudio({ bitrateKbps: Number(value) });
                    }
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isM4a ? (
              <Field label="Quality" htmlFor="dashboard-quality">
                <input
                  id="dashboard-quality"
                  type="number"
                  min={minBitrateForFormat("m4a")}
                  max={maxBitrateForChannels("m4a", outputChannels)}
                  step={1}
                  value={active.bitrateKbps}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (Number.isFinite(next)) {
                      updateAudio({ bitrateKbps: Math.round(next) });
                    }
                  }}
                  className={INPUT_CLASS}
                  style={{
                    color: colors.textPrimary,
                    borderColor: colors.border,
                  }}
                />
              </Field>
            ) : null}
          </div>
          {active.channels === "custom" ? (
            <div
              className="rounded-xl border p-3 flex flex-col gap-3"
              style={{ borderColor: colors.border }}
            >
              <div className="w-44">
                <OptionField label="Channel count">
                  <OptionDropdown
                    ariaLabel="Channel count"
                    value={String(active.customChannelCount)}
                    options={allowedChannelCounts(active.format).map(
                      (count) => ({
                        value: String(count),
                        label: String(count),
                      }),
                    )}
                    onChange={(value) => {
                      updateAudio({ customChannelCount: Number(value) });
                    }}
                    triggerClassName={DROPDOWN_TRIGGER_CLASS}
                    menuClassName={DROPDOWN_MENU_CLASS}
                  />
                </OptionField>
              </div>
              <div className="flex flex-col gap-2">
                {active.channelMatrix.map((row, index) => (
                  <div
                    key={index}
                    className="grid grid-cols-[96px_1fr_1fr] gap-2 items-center"
                  >
                    <span
                      className="text-xs font-medium"
                      style={{ color: colors.textSecondary }}
                    >
                      Channel {index + 1}
                    </span>
                    {(["left", "right"] as const).map((side, sideIndex) => (
                      <input
                        key={side}
                        aria-label={`Channel ${String(index + 1)} ${side}`}
                        type="number"
                        step={0.1}
                        value={row[sideIndex] ?? 0}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (!Number.isFinite(next)) return;
                          const matrix = active.channelMatrix.map((r) =>
                            r.slice(),
                          );
                          const target = matrix[index] ?? [0, 0];
                          target[sideIndex] = next;
                          matrix[index] = target;
                          updateAudio({ channelMatrix: matrix });
                        }}
                        className={INPUT_CLASS}
                        style={{
                          color: colors.textPrimary,
                          borderColor: colors.border,
                        }}
                      />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        <section className="flex flex-col gap-4 pb-6">
          <h2
            className={SECTION_LABEL_CLASS}
            style={{ color: colors.textSecondary }}
          >
            Mismatch
          </h2>
          <div className="w-72">
            <OptionDropdown
              ariaLabel="Format mismatch"
              value={settings.mismatchHandling}
              options={MISMATCH_OPTIONS}
              onChange={(value) => {
                onChange({ mismatchHandling: value as MismatchHandling });
              }}
              triggerClassName={DROPDOWN_TRIGGER_CLASS}
              menuClassName={DROPDOWN_MENU_CLASS}
            />
          </div>
        </section>
      </div>
    </div>
  );
}

type EpisodeSide = "source" | "dub";

function sideIssueLabel(
  entry: EpisodeEntry | null,
  side: EpisodeSide,
  t: TFunction,
): string {
  const duplicate: EpisodeIssue =
    side === "source" ? "duplicateSource" : "duplicateDub";
  const missing: EpisodeIssue =
    side === "source" ? "missingSource" : "missingDub";
  if (entry?.issues.includes(duplicate)) {
    return episodeIssueLabel(duplicate, t);
  }
  return episodeIssueLabel(missing, t);
}

const EPISODE_STATUS_PRESENTATION: Record<
  EpisodeVisualStatus,
  { label: string; className: string; Icon: typeof Circle }
> = {
  unopened: { label: "Unopened", className: "text-red-400", Icon: CircleX },
  opened: { label: "Opened", className: "text-amber-400", Icon: Circle },
  editing: { label: "Edited", className: "text-sky-400", Icon: Droplets },
  exported: {
    label: "Exported",
    className: "text-emerald-400",
    Icon: CircleCheck,
  },
};

function EpisodeStatusIcon({
  episode,
  status,
}: {
  episode: number;
  status: EpisodeStatusState;
}) {
  const visual = episodeVisualStatus(status);
  const { label, className, Icon } = EPISODE_STATUS_PRESENTATION[visual];
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid={`episode-status-${String(episode)}`}
      data-status={visual}
      className={`inline-flex items-center shrink-0 ${className}`}
    >
      <Icon className="w-4 h-4" aria-hidden="true" />
    </span>
  );
}

function EpisodeRow({
  row,
  status,
  isSelected,
  token,
  isLast,
  onOpenEpisode,
}: {
  row: DashboardEpisodeRow;
  status: EpisodeStatusState;
  isSelected: boolean;
  token?: string | null | undefined;
  isLast: boolean;
  onOpenEpisode: AudioEditorDashboardProps["onOpenEpisode"];
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const entry = row.entry;
  const selectable =
    entry !== null && isSelectableEpisode(entry) && onOpenEpisode !== undefined;
  const rowTint = isSelected
    ? `${ACCENT_CARD_TINT} ${ACCENT_CARD_TINT_HOVER}`
    : selectable
      ? "hover:bg-white/5"
      : "";
  return (
    <button
      type="button"
      data-testid={`episode-row-${String(row.episode)}`}
      data-selected={isSelected ? "true" : "false"}
      aria-current={isSelected ? "true" : undefined}
      disabled={!selectable}
      aria-label={entry ? `Open episode ${String(row.episode)}` : undefined}
      onClick={() => {
        if (entry && entry.source && entry.dub) {
          onOpenEpisode?.(entry, { source: entry.source, dub: entry.dub });
        }
      }}
      className={`w-full h-full text-left ${EPISODE_GRID_CLASS} items-center px-4 text-sm transition-colors ${
        isLast ? "" : "border-b"
      } ${selectable ? "cursor-pointer" : "cursor-default"} ${rowTint}`}
      style={{ borderColor: colors.border }}
    >
      <span className="flex flex-col min-w-0 justify-center">
        <span className="flex items-center gap-1.5 min-w-0">
          <EpisodeStatusIcon episode={row.episode} status={status} />
          <span
            className="text-sm font-medium leading-tight truncate"
            style={{ color: colors.textPrimary }}
          >
            {row.episode}
          </span>
        </span>
        <span
          className="text-xs truncate leading-tight"
          title={row.output}
          style={{ color: colors.textSecondary }}
        >
          {row.output}
        </span>
      </span>
      {row.sample ? (
        <>
          <SampleCell
            episode={row.episode}
            side="source"
            available={row.sample.hasSource}
          />
          <SampleCell
            episode={row.episode}
            side="dub"
            available={row.sample.hasDub}
          />
        </>
      ) : (
        <>
          {entry?.source ? (
            <EpisodeFileCell
              episode={row.episode}
              side="source"
              file={entry.source}
              token={token}
            />
          ) : (
            <MissingCell
              episode={row.episode}
              side="source"
              label={sideIssueLabel(entry, "source", t)}
            />
          )}
          {entry?.dub ? (
            <EpisodeFileCell
              episode={row.episode}
              side="dub"
              file={entry.dub}
              token={token}
            />
          ) : (
            <MissingCell
              episode={row.episode}
              side="dub"
              label={sideIssueLabel(entry, "dub", t)}
            />
          )}
        </>
      )}
    </button>
  );
}

function EpisodeFileCell({
  episode,
  side,
  file,
  token,
}: {
  episode: number;
  side: EpisodeSide;
  file: EpisodeDriveFile;
  token?: string | null | undefined;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const duration = useEpisodeDuration({ file, token });
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state={duration.status}
      className="flex items-center gap-2 min-w-0"
    >
      <span
        className="flex-1 truncate text-sm"
        title={file.name}
        style={{ color: colors.textPrimary }}
      >
        {file.name}
      </span>
      <EpisodeDurationCell episode={episode} side={side} state={duration} />
    </span>
  );
}

function EpisodeDurationCell({
  episode,
  side,
  state,
}: {
  episode: number;
  side: EpisodeSide;
  state: EpisodeDurationState;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const testId = `episode-duration-${side}-${String(episode)}`;
  const cellClass = "w-[84px] shrink-0 text-right text-xs whitespace-nowrap";
  if (state.status === "loading") {
    return (
      <span
        data-testid={testId}
        data-state="loading"
        aria-label={t("audio_editor_dashboard.duration_loading")}
        title={t("audio_editor_dashboard.duration_loading_title")}
        className={`${cellClass} animate-pulse`}
        style={{ color: colors.textSecondary }}
      >
        …
      </span>
    );
  }
  if (state.status === "error") {
    const noDuration = state.reason === "no_duration";
    const label = noDuration
      ? t("audio_editor_dashboard.duration_unavailable")
      : t("audio_editor_dashboard.duration_error");
    const title = noDuration
      ? t("audio_editor_dashboard.duration_unavailable_title")
      : t("audio_editor_dashboard.duration_error_title");
    return (
      <span
        data-testid={testId}
        data-state="error"
        title={title}
        aria-label={title}
        className={`${cellClass} font-medium ${
          noDuration ? "text-amber-400" : "text-red-400"
        }`}
      >
        {label}
      </span>
    );
  }
  const formatted = formatEpisodeDuration(state.duration);
  if (formatted === null) {
    const title = t("audio_editor_dashboard.duration_unavailable_title");
    return (
      <span
        data-testid={testId}
        data-state="error"
        title={title}
        aria-label={title}
        className={`${cellClass} font-medium text-amber-400`}
      >
        {t("audio_editor_dashboard.duration_unavailable")}
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      data-state="ready"
      title={formatted}
      className={`${cellClass} font-medium tabular-nums`}
      style={{ color: colors.textSecondary }}
    >
      {formatted}
    </span>
  );
}

function MissingCell({
  episode,
  side,
  label,
}: {
  episode: number;
  side: EpisodeSide;
  label: string;
}) {
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state="missing"
      className="text-xs font-medium text-amber-400 truncate"
      title={label}
    >
      {label}
    </span>
  );
}

function SampleCell({
  episode,
  side,
  available,
}: {
  episode: number;
  side: EpisodeSide;
  available: boolean;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  if (!available) {
    return (
      <MissingCell
        episode={episode}
        side={side}
        label={
          side === "source"
            ? t("audio_editor_dashboard.issue.missing_source")
            : t("audio_editor_dashboard.issue.missing_dub")
        }
      />
    );
  }
  return (
    <span
      data-testid={`episode-${side}-${String(episode)}`}
      data-state="sample"
      className="text-xs"
      style={{ color: colors.textSecondary }}
    >
      Sample
    </span>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div>
      <label
        htmlFor={htmlFor}
        className={FIELD_LABEL_CLASS}
        style={{ color: colors.textSecondary }}
      >
        {label}
      </label>
      {children}
    </div>
  );
}

function OptionField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div>
      <span
        className={FIELD_LABEL_CLASS}
        style={{ color: colors.textSecondary }}
      >
        {label}
      </span>
      {children}
    </div>
  );
}

const FOLDER_VALIDATION_DEBOUNCE_MS = 500;
const INPUT_ERROR_BORDER = "#f87171";

type FolderFieldStatus = "idle" | "checking" | "valid" | "error";

function FolderField({
  id,
  label,
  folderId,
  meta,
  token,
  onCommit,
}: {
  id: string;
  label: string;
  folderId: string;
  meta: FolderFieldMeta | null;
  token?: string | null | undefined;
  onCommit: (folderId: string, meta: FolderFieldMeta | null) => void;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const safeMeta = meta ?? null;
  const initialRaw = safeMeta?.raw ?? folderId;
  const [rawInput, setRawInput] = useState(initialRaw);
  const [focused, setFocused] = useState(false);
  const [status, setStatus] = useState<FolderFieldStatus>(
    initialRaw.trim() ? "checking" : "idle",
  );
  const [errorCode, setErrorCode] = useState<FolderErrorCode | null>(null);
  const rawInputRef = useRef(initialRaw);
  const commitRef = useRef(onCommit);
  const validateSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastValidatedRef = useRef<string | null>(null);

  useEffect(() => {
    commitRef.current = onCommit;
  }, [onCommit]);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const validate = useCallback(
    async (raw: string) => {
      if (!raw.trim()) return;
      lastValidatedRef.current = raw.trim();
      const seq = ++validateSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("checking");
      setErrorCode(null);
      try {
        const result = await resolveFolderInput(raw, token, controller.signal);
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        setStatus("valid");
        setErrorCode(null);
        commitRef.current(result.id, {
          kind: result.kind,
          raw,
          path: result.path,
        });
      } catch (err: unknown) {
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        setStatus("error");
        setErrorCode(folderErrorCode(err));
      }
    },
    [token],
  );

  useEffect(() => {
    const initial = rawInputRef.current;
    if (initial.trim()) {
      void validate(initial);
    }
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      validateSeqRef.current += 1;
    };
  }, [validate]);

  const handleChange = (next: string) => {
    rawInputRef.current = next;
    setRawInput(next);
    clearPendingTimer();
    abortRef.current?.abort();
    abortRef.current = null;
    validateSeqRef.current += 1;
    lastValidatedRef.current = null;
    if (!next.trim()) {
      setStatus("idle");
      setErrorCode(null);
      commitRef.current("", null);
      return;
    }
    setStatus("checking");
    setErrorCode(null);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void validate(next);
    }, FOLDER_VALIDATION_DEBOUNCE_MS);
  };

  const handleBlur = () => {
    setFocused(false);
    clearPendingTimer();
    const current = rawInputRef.current;
    if (!current.trim()) return;
    if (lastValidatedRef.current !== current.trim() || status === "error") {
      void validate(current);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    clearPendingTimer();
    const current = rawInputRef.current;
    if (current.trim()) void validate(current);
  };

  const parsedInput = parseFolderInput(rawInput);
  const isPathInput = parsedInput.ok && parsedInput.kind === "path";
  const matchesMeta =
    safeMeta !== null && rawInput.trim() === safeMeta.raw.trim();
  const resolvedPath =
    !isPathInput && status === "valid" && matchesMeta
      ? formatFolderPathLine(safeMeta.path)
      : "";
  const inputValue = isPathInput
    ? focused
      ? rawInput
      : matchesMeta && status !== "error"
        ? formatFolderDisplay(safeMeta.path)
        : truncateWithEllipsis(rawInput)
    : rawInput;
  const errorText =
    status === "error" && errorCode !== null
      ? t(FOLDER_ERROR_I18N_KEYS[errorCode])
      : null;

  return (
    <div>
      <div
        data-testid={`${id}-label-row`}
        className="mb-1.5 flex items-center h-5 min-w-0"
      >
        <label
          htmlFor={id}
          className="text-sm font-medium shrink-0 whitespace-nowrap"
          style={{ color: colors.textSecondary }}
        >
          {label}
        </label>
        {errorText ? (
          <span
            id={`${id}-error`}
            data-testid={`${id}-error`}
            role="alert"
            title={errorText}
            className="ml-2 min-w-0 flex-1 truncate text-xs font-medium text-red-400"
          >
            {errorText}
          </span>
        ) : resolvedPath ? (
          <span className="min-w-0 flex-1 truncate">
            <span
              className="text-sm"
              style={{ color: colors.textSecondary, fontWeight: 500 }}
            >
              {": "}
            </span>
            <span
              id={`${id}-path`}
              data-testid={`${id}-path`}
              title={resolvedPath}
              className="text-sm font-semibold"
              style={{ color: colors.textPrimary }}
            >
              {resolvedPath}
            </span>
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <FolderOpen
            className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: colors.textSecondary }}
            aria-hidden="true"
          />
          <input
            id={id}
            type="text"
            spellCheck={false}
            value={inputValue}
            onChange={(event) => {
              handleChange(event.target.value);
            }}
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
            aria-invalid={status === "error"}
            aria-describedby={status === "error" ? `${id}-error` : undefined}
            className={`${INPUT_CLASS} pl-10 pr-10 ${focused ? "" : "text-ellipsis"}`}
            style={{
              color: colors.textPrimary,
              borderColor:
                status === "error" ? INPUT_ERROR_BORDER : colors.border,
            }}
          />
          {status === "valid" ? (
            <Check
              data-testid={`${id}-valid`}
              className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-emerald-400"
              aria-hidden="true"
            />
          ) : null}
          {status === "error" ? (
            <X
              data-testid={`${id}-error-icon`}
              className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-red-400"
              aria-hidden="true"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
