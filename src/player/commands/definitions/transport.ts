import { seekRelative, SEEK_STEP_SECONDS } from "../../../hooks/player/utils";
import { usePlayerStore } from "../../../store/playerStore";
import { resetAdvanceGuard } from "../../../utils/playerError";
import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";
import { noModifiers } from "./helpers";

/** Fine seek step (Shift+Arrow). */
const SEEK_STEP_FINE_SECONDS = 1;
/** Long seek step (Shift+ArrowUp/Down). */
const SEEK_STEP_LARGE_SECONDS = 60;

/**
 * Transport chords. The single-key commands (S/P/N/F) use `noModifiers` + a
 * letter and therefore carry NO `shift` in their data: `noModifiers` checks
 * ctrl/meta/alt only, so the documented chord is the unshifted key even though
 * the matcher also fires on Shift+<key>. `consistency.test.ts` pins that leak
 * per command — widening the data here would change behaviour, not document it.
 *
 * The four seek commands are the opposite case: each matcher tests `shiftKey`
 * explicitly, so the fine/large steps own the SHIFTED chord and the 5s steps
 * own the unshifted one.
 */
export const TRANSPORT_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
    labelKey: "player.command.play_pause",
    shortcut: "Space",
    preventDefault: true,
    // Stored as the canonical word, not the raw " " a keydown reports: the
    // literal space is invisible in a label and lost by any trim/JSON path.
    defaultBindings: [{ key: "Space" }],
    match: (e) => noModifiers(e) && e.key === " ",
    run: (ctx) => {
      // Manual transport action: same storm-guard reset the PlayerBar buttons
      // apply (Fix I: buttons + keyboard reset, auto-advance does not).
      resetAdvanceGuard();
      ctx.togglePlay();
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_STOP,
    labelKey: "player.command.stop",
    shortcut: "S",
    preventDefault: false,
    // No `shift`: the matcher uses `noModifiers`, which checks ctrl/meta/alt
    // only, so the documented chord is the unshifted key.
    defaultBindings: [{ key: "s" }],
    match: (e) => noModifiers(e) && e.key.toLowerCase() === "s",
    run: (ctx) => {
      // No live track: pausing would latch the engine's pause intent onto the
      // NEXT load — stop must stay a no-op (mirror of the engine's seek guard).
      if (!usePlayerStore.getState().currentTrack) return;
      ctx.audio.pause();
      ctx.audio.seek(0);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_PREVIOUS,
    labelKey: "player.command.previous",
    shortcut: "P",
    preventDefault: false,
    defaultBindings: [{ key: "p" }],
    match: (e) => noModifiers(e) && e.key.toLowerCase() === "p",
    run: (ctx) => {
      resetAdvanceGuard();
      ctx.previous();
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_NEXT,
    labelKey: "player.command.next",
    shortcut: "N",
    preventDefault: false,
    defaultBindings: [{ key: "n" }],
    match: (e) => noModifiers(e) && e.key.toLowerCase() === "n",
    run: (ctx) => {
      resetAdvanceGuard();
      ctx.next();
    },
  },
  // The four seek pairs are the commands where `shift` must be EXPLICIT: each
  // matcher checks `e.shiftKey` in both directions, so the fine steps own the
  // shifted chord and the coarse steps own the unshifted one.
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_5,
    labelKey: "player.command.seek_forward_5",
    shortcut: "\u2192 5s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowRight" }],
    match: (e) => noModifiers(e) && !e.shiftKey && e.key === "ArrowRight",
    run: (ctx) => {
      seekRelative(ctx.audio, SEEK_STEP_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_5,
    labelKey: "player.command.seek_backward_5",
    shortcut: "\u2190 5s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowLeft" }],
    match: (e) => noModifiers(e) && !e.shiftKey && e.key === "ArrowLeft",
    run: (ctx) => {
      seekRelative(ctx.audio, -SEEK_STEP_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_1,
    labelKey: "player.command.seek_forward_1",
    shortcut: "Shift+\u2192 1s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowRight", shift: true }],
    match: (e) => noModifiers(e) && e.shiftKey && e.key === "ArrowRight",
    run: (ctx) => {
      seekRelative(ctx.audio, SEEK_STEP_FINE_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_1,
    labelKey: "player.command.seek_backward_1",
    shortcut: "Shift+\u2190 1s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowLeft", shift: true }],
    match: (e) => noModifiers(e) && e.shiftKey && e.key === "ArrowLeft",
    run: (ctx) => {
      seekRelative(ctx.audio, -SEEK_STEP_FINE_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_60,
    labelKey: "player.command.seek_forward_60",
    shortcut: "Shift+\u2191 60s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowUp", shift: true }],
    match: (e) => noModifiers(e) && e.shiftKey && e.key === "ArrowUp",
    run: (ctx) => {
      seekRelative(ctx.audio, SEEK_STEP_LARGE_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_60,
    labelKey: "player.command.seek_backward_60",
    shortcut: "Shift+\u2193 60s",
    preventDefault: true,
    repeatable: true,
    defaultBindings: [{ key: "ArrowDown", shift: true }],
    match: (e) => noModifiers(e) && e.shiftKey && e.key === "ArrowDown",
    run: (ctx) => {
      seekRelative(ctx.audio, -SEEK_STEP_LARGE_SECONDS);
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
    labelKey: "player.command.fullscreen",
    shortcut: "F",
    preventDefault: false,
    defaultBindings: [{ key: "f" }],
    match: (e) => noModifiers(e) && e.key.toLowerCase() === "f",
    run: (ctx) => {
      ctx.toggleFullscreen();
    },
  },
];
