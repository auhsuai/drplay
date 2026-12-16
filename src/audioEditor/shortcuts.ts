// Editor-scoped shortcut matcher. The screen only listens while mounted;
// detailed edit commands are wired in later phases, but the chord table is
// fixed here so the handler and future command dispatch share one source.

export interface EditorKeyEvent {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export type EditorShortcut =
  | "toggle-dashboard"
  | "export"
  | "toggle-playback"
  | "split-clip"
  | "join-clips"
  | "pitch-speed"
  | "undo"
  | "redo"
  | "copy"
  | "paste"
  | "cut"
  | "delete-selection"
  | "ripple-delete"
  | "duplicate"
  | "silence-selection"
  | "trim"
  | "split-tool"
  | "select-all"
  | "rename-clip"
  | "pitch-up"
  | "pitch-down"
  | "zoom-in"
  | "zoom-out";

export function matchEditorShortcut(
  event: EditorKeyEvent,
): EditorShortcut | null {
  if (event.metaKey) return null;
  const key = event.key.toLowerCase();
  const ctrl = event.ctrlKey;
  const shift = event.shiftKey;
  const alt = event.altKey;
  const plain = !ctrl && !shift && !alt;

  if (ctrl && shift && key === "f") return "toggle-dashboard";
  if (ctrl && shift && key === "e") return "export";
  if (plain && key === " ") return "toggle-playback";

  // Pitch clip ±1 semitone (dialog in phase 6; phase 2 stubs the command).
  if (alt && !ctrl && !shift && key === "arrowup") return "pitch-up";
  if (alt && !ctrl && !shift && key === "arrowdown") return "pitch-down";

  if (ctrl && shift && key === "z") return "redo";
  // Ctrl+Shift+P opens Pitch and Speed (phase 6 dialog); never plays selection.
  if (ctrl && shift && key === "p") return "pitch-speed";
  if (ctrl && !shift && !alt) {
    switch (key) {
      case "z":
        return "undo";
      case "i":
        return "split-clip";
      case "j":
        return "join-clips";
      case "c":
        return "copy";
      case "v":
        return "paste";
      case "x":
        return "cut";
      case "d":
        return "duplicate";
      case "l":
        return "silence-selection";
      case "t":
        return "trim";
      case "a":
        return "select-all";
      case "=":
        return "zoom-in";
      case "-":
        return "zoom-out";
      default:
        return null;
    }
  }

  if (shift && !ctrl && !alt && key === "delete") return "ripple-delete";
  if (plain && key === "delete") return "delete-selection";
  // S activates the split tool (not solo; Mute/Solo use the track buttons).
  if (plain && key === "s") return "split-tool";
  // F2 renames the selected clip (not the track).
  if (plain && key === "f2") return "rename-clip";

  return null;
}
