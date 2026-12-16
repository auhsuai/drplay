import { useEffect, useState } from "react";
import { Download, LayoutDashboard, Settings } from "lucide-react";
import {
  UndoStack,
  selectTrackCommand,
  setTrackMutedCommand,
  setTrackSoloCommand,
  setTrackVolumeCommand,
} from "../../audioEditor/edl";
import { clampPixelsPerSecond } from "../../audioEditor/timeline";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { matchEditorShortcut } from "../../audioEditor/shortcuts";
import {
  loadDashboardSettings,
  loadEditorSettings,
  saveDashboardSettings,
  saveEditorSettings,
  type DashboardSettings,
  type EditorSettings,
} from "../../audioEditor/settings";
import { createSampleEdl } from "../../audioEditor/sampleProject";
import { AudioEditorWorkspace } from "./AudioEditorWorkspace";
import { AudioEditorDashboard } from "./AudioEditorDashboard";
import { EditorSettingsDialog } from "./EditorSettingsDialog";

const INITIAL_PIXELS_PER_SECOND = 80;
const ZOOM_IN_FACTOR = 1.25;
const ZOOM_OUT_FACTOR = 0.8;
const WHEEL_ZOOM_IN_FACTOR = 1.15;
const WHEEL_ZOOM_OUT_FACTOR = 0.85;

interface AudioEditorScreenProps {
  /** Export hook; the real Drive/export pipeline is wired in phase 2/4. */
  onExport?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

export function AudioEditorScreen({ onExport }: AudioEditorScreenProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const [edl, setEdl] = useState(createSampleEdl);
  const [undoStack] = useState(() => new UndoStack());
  const [isDashboardOpen, setIsDashboardOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [pixelsPerSecond, setPixelsPerSecond] = useState(
    INITIAL_PIXELS_PER_SECOND,
  );
  const [scrollX, setScrollX] = useState(0);
  const [editorSettings, setEditorSettings] =
    useState<EditorSettings>(loadEditorSettings);
  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(
    loadDashboardSettings,
  );

  const updateEditorSettings = (next: EditorSettings) => {
    setEditorSettings(next);
    saveEditorSettings(next);
  };

  const updateDashboardSettings = (patch: Partial<DashboardSettings>) => {
    const next = { ...dashboardSettings, ...patch };
    setDashboardSettings(next);
    saveDashboardSettings(next);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const shortcut = matchEditorShortcut(event);
      if (!shortcut) return;
      const isGlobalEditorShortcut =
        shortcut === "toggle-dashboard" || shortcut === "export";
      if (isEditableTarget(event.target) && !isGlobalEditorShortcut) return;
      if (isDashboardOpen && !isGlobalEditorShortcut) return;

      event.preventDefault();
      event.stopPropagation();

      switch (shortcut) {
        case "toggle-dashboard":
          setIsDashboardOpen((open) => !open);
          break;
        case "export":
          onExport?.();
          break;
        case "toggle-playback":
          setIsPlaying((playing) => !playing);
          break;
        case "zoom-in":
          setPixelsPerSecond((pps) =>
            clampPixelsPerSecond(pps * ZOOM_IN_FACTOR),
          );
          break;
        case "zoom-out":
          setPixelsPerSecond((pps) =>
            clampPixelsPerSecond(pps * ZOOM_OUT_FACTOR),
          );
          break;
        case "undo":
          setEdl((current) => undoStack.undo(current));
          break;
        case "redo":
          setEdl((current) => undoStack.redo(current));
          break;
        case "solo-selected":
          if (edl.selectedTrackId) {
            const track = edl.tracks.find(
              (item) => item.id === edl.selectedTrackId,
            );
            if (track) {
              setEdl((current) =>
                undoStack.execute(
                  current,
                  setTrackSoloCommand(track.id, !track.solo),
                ),
              );
            }
          }
          break;
        default:
          // Remaining edit commands are implemented in phases 3/6.
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isDashboardOpen, onExport, edl.selectedTrackId, edl.tracks, undoStack]);

  useEffect(() => {
    const handleWheel = (event: WheelEvent) => {
      if (isDashboardOpen || !event.ctrlKey) return;
      event.preventDefault();
      setPixelsPerSecond((pps) =>
        clampPixelsPerSecond(
          pps *
            (event.deltaY < 0 ? WHEEL_ZOOM_IN_FACTOR : WHEEL_ZOOM_OUT_FACTOR),
        ),
      );
    };
    const options = {
      passive: false,
      capture: true,
    } as unknown as EventListenerOptions;
    window.addEventListener("wheel", handleWheel as EventListener, options);
    return () => {
      window.removeEventListener(
        "wheel",
        handleWheel as EventListener,
        options,
      );
    };
  }, [isDashboardOpen]);

  const runCommand = (command: ReturnType<typeof setTrackMutedCommand>) => {
    setEdl((current) => undoStack.execute(current, command));
  };

  const toolbarButtonClass =
    "flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors";

  return (
    <main
      data-testid="editor-root"
      className="flex-1 min-h-0 flex flex-col"
      style={{ background: colors.appBackground, color: colors.textPrimary }}
    >
      <div
        className="shrink-0 h-12 px-4 flex items-center justify-end gap-2 border-b"
        style={{ borderColor: colors.border }}
      >
        <button
          type="button"
          aria-pressed={isDashboardOpen}
          title="Ctrl+Shift+F"
          onClick={() => {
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
            onExport?.();
          }}
          className={`${toolbarButtonClass} bg-brand-primary hover:bg-brand-hover text-white`}
        >
          <Download className="w-4 h-4" aria-hidden="true" />
          Export
        </button>
        <button
          type="button"
          onClick={() => {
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
        />
      ) : (
        <AudioEditorWorkspace
          edl={edl}
          isPlaying={isPlaying}
          fitTrackHeight={editorSettings.fitTrackHeight}
          pixelsPerSecond={pixelsPerSecond}
          scrollX={scrollX}
          onScrollXChange={setScrollX}
          onSelectTrack={(trackId) => {
            runCommand(selectTrackCommand(trackId));
          }}
          onVolumeChange={(trackId, volumeDb) => {
            runCommand(setTrackVolumeCommand(trackId, volumeDb));
          }}
          onToggleMute={(trackId, muted) => {
            runCommand(setTrackMutedCommand(trackId, muted));
          }}
          onToggleSolo={(trackId, solo) => {
            runCommand(setTrackSoloCommand(trackId, solo));
          }}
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
    </main>
  );
}
