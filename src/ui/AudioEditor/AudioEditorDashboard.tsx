import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FolderOpen } from "lucide-react";
import { OptionDropdown } from "../components/OptionDropdown";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import {
  formatEpisodeFileName,
  type BitRateMode,
  type ChannelMode,
  type DashboardSettings,
  type ExportFormat,
  type MismatchHandling,
} from "../../audioEditor/settings";
import { SAMPLE_EPISODES } from "../../audioEditor/sampleProject";
import {
  groupEpisodes,
  isSelectableEpisode,
  loadEpisodeCache,
  scanEpisodes,
  type EpisodeDriveFile,
  type EpisodeEntry,
} from "../../audioEditor/episodeScan";

interface AudioEditorDashboardProps {
  settings: DashboardSettings;
  onChange: (patch: Partial<DashboardSettings>) => void;
  token?: string | null | undefined;
  onOpenEpisode?: (
    entry: EpisodeEntry,
    files: { source: EpisodeDriveFile; dub: EpisodeDriveFile },
  ) => void;
}

function episodeIssueLabel(issue: EpisodeEntry["issues"][number]): string {
  switch (issue) {
    case "missingSource":
      return "Missing source";
    case "missingDub":
      return "Missing dub";
    case "duplicateSource":
      return "Duplicate source";
    case "duplicateDub":
      return "Duplicate dub";
  }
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

const SAMPLE_RATE_OPTIONS = [
  8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000,
].map((rate) => ({ value: String(rate), label: `${String(rate)} Hz` }));

const BIT_DEPTH_OPTIONS = [16, 24, 32].map((bits) => ({
  value: String(bits),
  label: `${String(bits)}-bit`,
}));

const BIT_RATE_MODE_OPTIONS: { value: BitRateMode; label: string }[] = [
  { value: "variable", label: "Variable" },
  { value: "constant", label: "Constant" },
  { value: "average", label: "Average" },
];

const QUALITY_OPTIONS = Array.from({ length: 10 }, (_, q) => ({
  value: String(q),
  label: String(q),
}));

const DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-3 bg-[#1e1e1e] text-[#f0f5fa] text-sm font-medium rounded-xl px-3.5 py-2.5 hover:bg-[#2a2b2f] transition-all duration-200 w-full justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group border border-[#33383d]";
const DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-2 w-full min-w-44 bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

export function AudioEditorDashboard({
  settings,
  onChange,
  token,
  onOpenEpisode,
}: AudioEditorDashboardProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const isLossless = settings.format === "wav" || settings.format === "flac";
  const isLossy = settings.format === "mp3" || settings.format === "m4a";
  const hasFolders = Boolean(
    settings.sourceFolderId.trim() && settings.dubFolderId.trim(),
  );
  const [realEpisodes, setRealEpisodes] = useState<EpisodeEntry[] | null>(null);
  const [scannedAt, setScannedAt] = useState<number | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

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
          setScanError("Sign in to Google Drive to scan episode folders");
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
          pattern: settings.episodePattern,
          signal: controller.signal,
          onProgress: (partial) => {
            if (aborted()) return;
            if (partial.folder === "source") sourceFiles = partial.files;
            else dubFiles = partial.files;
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
      } catch (err: unknown) {
        if (aborted()) return;
        setIsScanning(false);
        setScanError(err instanceof Error ? err.message : "Folder scan failed");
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
    settings.episodePattern,
    token,
  ]);

  const episodeRows = useMemo(() => {
    if (!hasFolders) {
      return SAMPLE_EPISODES.map((item) => ({
        key: `sample-${String(item.episode)}`,
        episode: item.episode,
        output: formatEpisodeFileName(settings, item.episode),
        issues: !item.hasSource
          ? ["Missing source"]
          : !item.hasDub
            ? ["Missing dub"]
            : [],
        entry: null as EpisodeEntry | null,
      }));
    }
    return (realEpisodes ?? []).map((entry) => ({
      key: `real-${String(entry.episode)}`,
      episode: entry.episode,
      output: formatEpisodeFileName(settings, entry.episode),
      issues: entry.issues.map(episodeIssueLabel),
      entry,
    }));
  }, [hasFolders, realEpisodes, settings]);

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
              value={settings.sourceFolderId}
              onChange={(value) => {
                onChange({ sourceFolderId: value });
              }}
            />
            <FolderField
              id="dashboard-dub-folder"
              label="Dub folder"
              value={settings.dubFolderId}
              onChange={(value) => {
                onChange({ dubFolderId: value });
              }}
            />
            <FolderField
              id="dashboard-export-folder"
              label="Export folder"
              value={settings.exportFolderId}
              onChange={(value) => {
                onChange({ exportFolderId: value });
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
                <span className="text-amber-400">{scanError}</span>
              ) : null}
            </div>
          ) : null}
          <div
            className="rounded-xl border overflow-hidden"
            style={{ borderColor: colors.border }}
          >
            <div
              className="grid grid-cols-[80px_1fr] gap-3 px-4 py-2 text-xs font-semibold uppercase tracking-wider border-b"
              style={{
                color: colors.textSecondary,
                borderColor: colors.border,
              }}
            >
              <span>Episode</span>
              <span>Output</span>
            </div>
            <ul>
              {episodeRows.map((row) => {
                const selectable =
                  row.entry !== null &&
                  isSelectableEpisode(row.entry) &&
                  onOpenEpisode !== undefined;
                return (
                  <li key={row.key}>
                    <button
                      type="button"
                      disabled={!selectable}
                      aria-label={
                        row.entry
                          ? `Open episode ${String(row.episode)}`
                          : undefined
                      }
                      onClick={() => {
                        if (row.entry && row.entry.source && row.entry.dub) {
                          onOpenEpisode?.(row.entry, {
                            source: row.entry.source,
                            dub: row.entry.dub,
                          });
                        }
                      }}
                      className={`w-full text-left grid grid-cols-[80px_1fr_auto] gap-3 items-center px-4 py-2.5 text-sm border-b last:border-b-0 ${
                        selectable
                          ? "cursor-pointer hover:bg-white/5"
                          : "cursor-default"
                      }`}
                      style={{ borderColor: colors.border }}
                    >
                      <span style={{ color: colors.textPrimary }}>
                        {row.episode}
                      </span>
                      <span style={{ color: colors.textPrimary }}>
                        {row.output}
                      </span>
                      {row.issues.length > 0 ? (
                        <span className="text-xs font-medium text-amber-400">
                          {row.issues.join(", ")}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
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
              value={settings.format}
              options={FORMAT_OPTIONS}
              onChange={(value) => {
                onChange({ format: value as ExportFormat });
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
                value={settings.channels}
                options={CHANNEL_OPTIONS}
                onChange={(value) => {
                  onChange({ channels: value as ChannelMode });
                }}
                triggerClassName={DROPDOWN_TRIGGER_CLASS}
                menuClassName={DROPDOWN_MENU_CLASS}
              />
            </OptionField>
            <OptionField label="Sample rate">
              <OptionDropdown
                ariaLabel="Sample rate"
                value={String(settings.sampleRate)}
                options={SAMPLE_RATE_OPTIONS}
                onChange={(value) => {
                  onChange({ sampleRate: Number(value) });
                }}
                triggerClassName={DROPDOWN_TRIGGER_CLASS}
                menuClassName={DROPDOWN_MENU_CLASS}
              />
            </OptionField>
            {isLossless ? (
              <OptionField label="Bit depth">
                <OptionDropdown
                  ariaLabel="Bit depth"
                  value={String(settings.bitDepth)}
                  options={BIT_DEPTH_OPTIONS}
                  onChange={(value) => {
                    onChange({ bitDepth: Number(value) });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isLossy ? (
              <OptionField label="Bit rate mode">
                <OptionDropdown
                  ariaLabel="Bit rate mode"
                  value={settings.bitRateMode}
                  options={BIT_RATE_MODE_OPTIONS}
                  onChange={(value) => {
                    onChange({ bitRateMode: value as BitRateMode });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isLossy ? (
              <OptionField label="Quality">
                <OptionDropdown
                  ariaLabel="Quality"
                  value={String(settings.quality)}
                  options={QUALITY_OPTIONS}
                  onChange={(value) => {
                    onChange({ quality: Number(value) });
                  }}
                  triggerClassName={DROPDOWN_TRIGGER_CLASS}
                  menuClassName={DROPDOWN_MENU_CLASS}
                />
              </OptionField>
            ) : null}
            {isLossy ? (
              <Field label="Level dB" htmlFor="dashboard-level">
                <input
                  id="dashboard-level"
                  type="number"
                  min={-60}
                  max={12}
                  step={0.5}
                  value={settings.levelDb}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (Number.isFinite(next)) onChange({ levelDb: next });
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

function FolderField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div>
      <label
        htmlFor={id}
        className={FIELD_LABEL_CLASS}
        style={{ color: colors.textSecondary }}
      >
        {label}
      </label>
      <div className="relative">
        <FolderOpen
          className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: colors.textSecondary }}
          aria-hidden="true"
        />
        <input
          id={id}
          type="text"
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          className={`${INPUT_CLASS} pl-10`}
          style={{ color: colors.textPrimary, borderColor: colors.border }}
        />
      </div>
    </div>
  );
}
