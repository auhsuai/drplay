import {
  getSpeed,
  setSpeed,
  SPEED_NORMAL,
  speedStep,
} from "../../../lib/mpvControl";
import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";
import { noModifiers } from "./helpers";

/**
 * Speed commands. Punctuation is kept verbatim (`[`, `]`, `=`): S1 guarantees
 * `=` and `+` are distinct keys, so speed reset is the bare `=` only while
 * Ctrl+= is zoom-in.
 */
export const PLAYBACK_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SPEED_DOWN,
    labelKey: "player.command.speed_down",
    shortcut: "[",
    preventDefault: false,
    repeatable: true,
    defaultBindings: [{ key: "[" }],
    match: (e) => noModifiers(e) && e.key === "[",
    run: async () => {
      await setSpeed(speedStep(await getSpeed(), -1));
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SPEED_UP,
    labelKey: "player.command.speed_up",
    shortcut: "]",
    preventDefault: false,
    repeatable: true,
    defaultBindings: [{ key: "]" }],
    match: (e) => noModifiers(e) && e.key === "]",
    run: async () => {
      await setSpeed(speedStep(await getSpeed(), 1));
    },
  },
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SPEED_NORMAL,
    labelKey: "player.command.speed_normal",
    shortcut: "=",
    preventDefault: false,
    // Only the plain "=" spelling: this is speed reset, and Ctrl+= is zoom-in.
    defaultBindings: [{ key: "=" }],
    match: (e) => noModifiers(e) && e.key === "=",
    run: async () => {
      await setSpeed(SPEED_NORMAL);
    },
  },
];
