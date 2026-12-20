import { useMemo, useRef, useSyncExternalStore } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import { OptionDropdown } from "../../components/OptionDropdown";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import {
  allowedChannelCounts,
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
import {
  getEpisodeStatusSnapshot,
  subscribeEpisodeStatus,
} from "../../../audioEditor/episodeStatus";
import { EPISODE_GRID_CLASS, INPUT_CLASS } from "./constants";
import { EpisodeRow } from "./EpisodeRow";
import { Field, FolderField, OptionField } from "./fields";
import type { AudioEditorDashboardProps } from "./types";
import { scanErrorLabel, useDashboardScan } from "./useDashboardScan";

const EPISODE_ROW_HEIGHT_PX = 56;
const EPISODE_LIST_MAX_HEIGHT_PX = 448;
const EPISODE_LIST_OVERSCAN = 4;

const SECTION_LABEL_CLASS = "text-xs font-semibold uppercase tracking-wider";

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
  const { episodeRows, scannedAt, isScanning, scanError } = useDashboardScan({
    settings,
    hasFolders,
    token,
  });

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
