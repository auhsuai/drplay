import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";

/**
 * PiP commands. The only SYSTEM-LOCKED entry in the registry: the floating PiP
 * window has its own Ctrl+P listener outside this table, so this binding may
 * never be edited or removed by the settings screen — only appended to.
 */
export const PIP_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE,
    labelKey: "player.command.picture_in_picture",
    shortcut: "Ctrl+P",
    preventDefault: true,
    // Ctrl-only on purpose, NOT `commandModifier`: that helper also accepts
    // metaKey, and Meta+P is asserted to stay unbound (see commands.test.ts —
    // the app/webview owns the Cmd chords). Ctrl is also what keeps this
    // disjoint from PLAYER_PREVIOUS, whose matcher is `noModifiers` + "p".
    match: (e) =>
      e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "p",
    // Locked because the floating PiP window has its OWN Ctrl+P listener
    // (usePipViewLifecycle) that never consults this registry: rebinding or
    // removing this chord here would not reach that window, so the settings
    // screen may only append, never edit.
    defaultBindings: [{ key: "p", ctrl: true }],
    systemLocked: true,
    run: (ctx) => {
      // Direction lives in App (it owns isPipActive); the command stays a
      // single, optional delegation so a context without PiP is a no-op.
      ctx.togglePip?.();
    },
  },
];
