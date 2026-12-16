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
  | "play-selection"
  | "undo"
  | "redo"
  | "copy"
  | "paste"
  | "cut"
  | "delete-selection"
  | "ripple-delete"
  | "duplicate"
  | "toggle-loop"
  | "trim"
  | "solo-selected"
  | "select-all"
  | "rename-track"
  | "move-track-up"
  | "move-track-down"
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

  if (alt && !ctrl && !shift && key === "arrowup") return "move-track-up";
  if (alt && !ctrl && !shift && key === "arrowdown") return "move-track-down";

  if (ctrl && shift && key === "z") return "redo";
  if (ctrl && shift && key === "p") return "play-selection";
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
        return "toggle-loop";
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
  if (plain && key === "s") return "solo-selected";
  if (plain && key === "f2") return "rename-track";

  return null;
}
