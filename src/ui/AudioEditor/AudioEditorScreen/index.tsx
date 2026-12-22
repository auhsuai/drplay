import { Download, LayoutDashboard, Settings } from "lucide-react";
import { ModalPortal } from "../../components/ModalPortal";
import {
  setTrackMutedCommand,
  setTrackSoloCommand,
  setTrackVolumeCommand,
} from "../../../audioEditor/edl";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import { PitchSpeedDialog } from "../PitchSpeedDialog";
import { ResampleTrackDialog } from "../ResampleTrackDialog";
import { UploadConflictDialog } from "../../MainContent/components/upload/UploadConflictDialog";
import { AudioEditorWorkspace } from "../AudioEditorWorkspace";
import { AudioEditorDashboard } from "../AudioEditorDashboard";
import { EditorSettingsDialog } from "../EditorSettingsDialog";
import { RetentionNoticeDialog } from "../RetentionNoticeDialog";
import { WorkspaceReimportDialog } from "../WorkspaceReimportDialog";
import { useAudioEditorScreen } from "./hooks/useAudioEditorScreen";

interface AudioEditorScreenProps {
  /** Export hook; the real Drive/export pipeline is wired in a later phase. */
  onExport?: () => void;
  token?: string | null;
}

export function AudioEditorScreen({ onExport, token }: AudioEditorScreenProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const {
    loadMetrics,
    isDashboardOpen,
    setIsDashboardOpen,
    reimportBlockingRef,
    runExport,
    dashboardSettings,
    updateDashboardSettings,
    currentEpisode,
    handleOpenEpisode,
    edl,
    isPlaying,
    trackLevelsDb,
    editorSettings,
    view,
    playheadFrame,
    getPlayheadFrame,
    selection,
    sourceRuntime,
    waveformVersion,
    loadingStatus,
    projectError,
    splitToolActive,
    setView,
    handleSelectionChange,
    handleSeek,
    edlRef,
    setEdl,
    handleSelectClips,
    applyEdit,
    runCommand,
    handleRenameTrack,
    handleDuplicateTrack,
    handleDeleteTrack,
    handleTrackFormat,
    handleTrackRate,
    handleResampleTrack,
    handleApplySetup,
    handleViewportWidthChange,
    isSettingsOpen,
    setIsSettingsOpen,
    updateEditorSettings,
    reimportState,
    reimportRunRef,
    retentionNoticeOpen,
    closeRetentionNotice,
    pitchSpeedTarget,
    applyPitchSpeed,
    setPitchSpeedTarget,
    resampleTarget,
    commitResampleTrack,
    setResampleTrackTarget,
    trackRenameTarget,
    setTrackRenameTarget,
    trackRenameInputRef,
    commitTrackRename,
    renameTarget,
    setRenameTarget,
    renameInputRef,
    commitRename,
  } = useAudioEditorScreen({ onExport, token });

  const toolbarButtonClass =
    "flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors";

  return (
    <main
      data-testid="editor-root"
      data-load-audio-ms={loadMetrics.audioReadyMs}
      data-load-waveform-ms={loadMetrics.waveformReadyMs}
      className="flex-1 min-h-0 flex flex-col overflow-hidden"
      style={{ background: colors.appBackground, color: colors.textPrimary }}
    >
      <div
        data-testid="editor-toolbar"
        className="shrink-0 h-12 px-4 flex items-center justify-between gap-2 border-b"
        style={{ borderColor: colors.border }}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={isDashboardOpen}
            title="Ctrl+Shift+F"
            onClick={() => {
              if (reimportBlockingRef.current) return;
              setIsDashboardOpen((open) => !open);
            }}
            className={toolbarButtonClass}
            style={{
              background: isDashboardOpen
                ? "rgba(66, 133, 244, 0.16)"
                : "transparent",
              color: isDashboardOpen ? colors.focusBorder : colors.textPrimary,
              border: `1px solid ${colors.border}`,
            }}
          >
            <LayoutDashboard className="w-4 h-4" aria-hidden="true" />
            Dashboard
          </button>
          <button
            type="button"
            title="Ctrl+Shift+E"
            onClick={() => {
              void runExport();
            }}
            className={`${toolbarButtonClass} bg-brand-primary hover:bg-brand-hover text-white`}
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            Export
          </button>
        </div>
        <button
          type="button"
          onClick={() => {
            if (reimportBlockingRef.current) return;
            setIsSettingsOpen(true);
          }}
          className={toolbarButtonClass}
          style={{
            color: colors.textPrimary,
            border: `1px solid ${colors.border}`,
          }}
        >
          <Settings className="w-4 h-4" aria-hidden="true" />
          Editor settings
        </button>
      </div>

      {isDashboardOpen ? (
        <AudioEditorDashboard
          settings={dashboardSettings}
          onChange={updateDashboardSettings}
          token={token}
          selectedEpisode={currentEpisode}
          onOpenEpisode={(entry, files) => {
            void handleOpenEpisode(entry, files);
          }}
        />
      ) : (
        <AudioEditorWorkspace
          edl={edl}
          isPlaying={isPlaying}
          trackLevelsDb={trackLevelsDb}
          fitTrackHeight={editorSettings.fitTrackHeight}
          view={view}
          playheadFrame={playheadFrame}
          getPlayheadFrame={getPlayheadFrame}
          selection={selection}
          sources={sourceRuntime}
          waveformVersion={waveformVersion}
          loadingStatus={loadingStatus}
          projectError={projectError}
          splitToolActive={splitToolActive}
          onViewChange={setView}
          onSelectionChange={handleSelectionChange}
          onSeek={handleSeek}
          onSelectTrack={(trackId) => {
            if (reimportBlockingRef.current) return;
            const current = edlRef.current;
            if (current.selectedTrackId === trackId) return;
            const next = { ...current, selectedTrackId: trackId };
            edlRef.current = next;
            setEdl(next);
          }}
          onSelectClips={handleSelectClips}
          onApplyEdit={applyEdit}
          onVolumeChange={(trackId, volumeDb) => {
            runCommand(setTrackVolumeCommand(trackId, volumeDb), false);
          }}
          onToggleMute={(trackId, muted) => {
            runCommand(setTrackMutedCommand(trackId, muted));
          }}
          onToggleSolo={(trackId, solo) => {
            runCommand(setTrackSoloCommand(trackId, solo));
          }}
          onRenameTrack={handleRenameTrack}
          onDuplicateTrack={handleDuplicateTrack}
          onDeleteTrack={handleDeleteTrack}
          onTrackFormat={handleTrackFormat}
          onTrackRate={handleTrackRate}
          onResampleTrack={handleResampleTrack}
          onApplySetup={handleApplySetup}
          onViewportWidthChange={handleViewportWidthChange}
        />
      )}

      {isSettingsOpen ? (
        <EditorSettingsDialog
          settings={editorSettings}
          onChange={updateEditorSettings}
          onClose={() => {
            setIsSettingsOpen(false);
          }}
        />
      ) : null}

      {reimportState ? (
        <WorkspaceReimportDialog
          status={reimportState.status}
          percent={reimportState.percent}
          error={reimportState.error}
          onRetry={() => {
            void reimportRunRef.current?.();
          }}
        />
      ) : null}

      {retentionNoticeOpen ? (
        <RetentionNoticeDialog onClose={closeRetentionNotice} />
      ) : null}

      {pitchSpeedTarget ? (
        <PitchSpeedDialog
          clipLabel={pitchSpeedTarget.clipLabel}
          initial={pitchSpeedTarget.initial}
          onApply={applyPitchSpeed}
          onClose={() => {
            setPitchSpeedTarget(null);
          }}
        />
      ) : null}

      {resampleTarget ? (
        <ResampleTrackDialog
          trackName={resampleTarget.trackName}
          currentRate={resampleTarget.currentRate}
          onResample={commitResampleTrack}
          onClose={() => {
            setResampleTrackTarget(null);
          }}
        />
      ) : null}

      {trackRenameTarget ? (
        <ModalPortal>
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Rename track"
              className="w-72 rounded-xl border p-4 shadow-2xl"
              style={{
                background: colors.panelBackground,
                borderColor: colors.border,
              }}
            >
              <label
                htmlFor="editor-rename-track-input"
                className="block text-xs mb-1"
                style={{ color: colors.textSecondary }}
              >
                Track name
              </label>
              <input
                id="editor-rename-track-input"
                ref={trackRenameInputRef}
                aria-label="Rename track"
                spellCheck={false}
                value={trackRenameTarget.value}
                onChange={(event) => {
                  setTrackRenameTarget({
                    trackId: trackRenameTarget.trackId,
                    value: event.target.value,
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    commitTrackRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setTrackRenameTarget(null);
                  }
                }}
                className="w-full rounded-lg px-3 py-2 text-sm outline-none"
                style={{
                  background: colors.appBackground,
                  color: colors.textPrimary,
                  border: `1px solid ${colors.border}`,
                }}
              />
              <p
                className="mt-2 text-[11px]"
                style={{ color: colors.textSecondary }}
              >
                Enter to save · Esc to cancel
              </p>
            </div>
          </div>
        </ModalPortal>
      ) : null}

      <UploadConflictDialog />

      {renameTarget ? (
        <ModalPortal>
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Rename clip"
              className="w-72 rounded-xl border p-4 shadow-2xl"
              style={{
                background: colors.panelBackground,
                borderColor: colors.border,
              }}
            >
              <label
                htmlFor="editor-rename-clip-input"
                className="block text-xs mb-1"
                style={{ color: colors.textSecondary }}
              >
                Clip name
              </label>
              <input
                id="editor-rename-clip-input"
                ref={renameInputRef}
                aria-label="Rename clip"
                spellCheck={false}
                value={renameTarget.value}
                onChange={(event) => {
                  setRenameTarget({
                    clipId: renameTarget.clipId,
                    value: event.target.value,
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.stopPropagation();
                    commitRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setRenameTarget(null);
                  }
                }}
                className="w-full rounded-lg px-3 py-2 text-sm outline-none"
                style={{
                  background: colors.appBackground,
                  color: colors.textPrimary,
                  border: `1px solid ${colors.border}`,
                }}
              />
              <p
                className="mt-2 text-[11px]"
                style={{ color: colors.textSecondary }}
              >
                Enter to save · Esc to cancel
              </p>
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </main>
  );
}
