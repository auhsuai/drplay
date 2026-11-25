import { usePlayerStore } from "../../../store/playerStore";
import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";
import { commandModifier, noModifiers } from "./helpers";

/**
 * Queue commands. QUEUE_TOGGLE carries two bindings (F8 canonical + Ctrl+Q
 * alias), PLAYMODE_CYCLE carries an EMPTY array — not an absent field — because
 * the command exists and must be listed as bindable-but-unset, and SHUFFLE is
 * the shifted sibling of SNAPSHOT's Ctrl+S.
 */
export const QUEUE_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE,
    labelKey: "player.command.queue_toggle",
    // F8 is the canonical binding (spec §8/§11); Ctrl+Q is kept as an alias
    // of this SAME command so the old shortcut keeps its exact behavior.
    shortcut: "F8",
    preventDefault: true,
    // Two bindings because the command genuinely accepts two chords: F8 is
    // canonical, Ctrl+Q is the alias the settings screen must show and keep.
    defaultBindings: [{ key: "F8" }, { key: "q", ctrl: true }],
    match: (e) =>
      (noModifiers(e) && e.key === "F8") ||
      (commandModifier(e) && e.key.toLowerCase() === "q"),
    run: (ctx) => {
      ctx.toggleQueue();
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_PLAYMODE_CYCLE,
    labelKey: "player.command.playmode_cycle",
    // No keyboard binding (spec §8 gives F8 to the queue) — the command stays
    // defined for the D2b menu, which runs it through runPlayerCommand.
    shortcut: "",
    preventDefault: false,
    // Empty ARRAY, not absent: the command exists and is bindable, it just has
    // no default chord, so the settings screen must list it as "not set".
    // `formatBindings([])` is "" — the same empty label the menu renders today.
    defaultBindings: [],
    match: () => false,
    run: (ctx) => {
      // Reuses App's NEXT_MODE handler (usePlayerQueue.handleTogglePlayMode).
      ctx.togglePlayMode();
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SHUFFLE,
    labelKey: "player.command.shuffle",
    shortcut: "Ctrl+Shift+S",
    preventDefault: true,
    defaultBindings: [{ key: "s", ctrl: true, shift: true }],
    match: (e) =>
      commandModifier(e) && e.shiftKey && e.key.toLowerCase() === "s",
    run: (ctx) => {
      // Toggle shuffle on/off through App's handleSetPlayMode, which rebuilds
      // the playback queue with the existing shuffle logic — no new logic here.
      const { playMode } = usePlayerStore.getState();
      ctx.setPlayMode(playMode === "shuffle" ? "normal" : "shuffle");
    },
  },
];
