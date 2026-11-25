// @vitest-environment jsdom
/**
 * The contract between the DATA and the PREDICATE of every player command.
 *
 * `defaultBindings` is what the settings screen reads, edits and persists;
 * `match` is what the registry actually runs. Two representations of the same
 * fact will drift unless something forces them together, and the drift is
 * invisible: a stale binding simply stops firing (or worse, keeps firing after
 * the user removed it). This file is that force.
 *
 * Direction matters. We assert binding -> match, never match -> binding, and
 * the asymmetry is deliberate: several matchers are deliberately WIDER than
 * their documented chord (`noModifiers` ignores Shift, `commandModifier` also
 * accepts Meta). The wide side is recorded by explicit tests further down, so
 * the extra acceptance is a decision with a name rather than an accident.
 */
import { describe, expect, it } from "vitest";
import {
  PLAYER_COMMAND_IDS,
  type PlayerCommand,
  type PlayerCommandId,
} from "../ids";
import { PLAYER_COMMANDS } from "../registry";
import {
  formatBindings,
  isBindingShapeValid,
  sameBinding,
  type KeyBinding,
} from "./binding";

/**
 * A key no command binds, used to prove a matcher is not a catch-all. F24 is
 * outside every player chord and is not on any OS/webview accelerator list.
 */
const UNUSED_PROBE_KEY = "F24";

/**
 * ...with a modifier pair, to catch a matcher that only checks one modifier,
 * and bare, to catch a matcher that ignores modifiers entirely.
 */
const UNUSED_PROBE_CHORDS: readonly KeyboardEventInit[] = [
  { key: UNUSED_PROBE_KEY, ctrlKey: true, altKey: true },
  { key: UNUSED_PROBE_KEY },
];

/**
 * The `KeyboardEvent.key` a REAL keydown reports for a binding. Only the space
 * bar differs from the canonical token S1 chose: the event carries a literal
 * " ", the binding stores the readable "Space".
 */
function eventKeyFor(binding: KeyBinding): string {
  return binding.key === "Space" ? " " : binding.key;
}

/** The keydown a user produces to trigger this binding, exactly. */
function eventFor(binding: KeyBinding): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key: eventKeyFor(binding),
    ctrlKey: binding.ctrl === true,
    altKey: binding.alt === true,
    shiftKey: binding.shift === true,
  });
}

/**
 * The same chord with Shift held, spelled the way a US-layout keydown reports
 * it: letters upper-case, and the digit/punctuation row punched ("=" -> "+",
 * "[" -> "{"). Shift changes the reported `key`, not just the flag, so a probe
 * that only flips `shiftKey` would under-report the leak.
 */
function shiftHeldEvent(binding: KeyBinding): KeyboardEvent {
  const key = shiftedKeyFor(binding);
  return new KeyboardEvent("keydown", {
    key,
    ctrlKey: binding.ctrl === true,
    altKey: binding.alt === true,
    shiftKey: true,
  });
}

/** Shifted `key` for the number/punctuation row; everything else is upper-cased. */
const SHIFTED_PUNCTUATION: Readonly<Record<string, string>> = {
  "=": "+",
  "-": "_",
  "0": ")",
  "[": "{",
  "]": "}",
};

function shiftedKeyFor(binding: KeyBinding): string {
  const key = eventKeyFor(binding);
  const punched = SHIFTED_PUNCTUATION[key];
  if (punched !== undefined) return punched;
  return key.length === 1 ? key.toUpperCase() : key;
}

function bindingListOf(command: PlayerCommand): readonly KeyBinding[] {
  return command.defaultBindings ?? [];
}

/**
 * Every command whose matcher accepts a chord with Shift held that the data
 * does NOT declare — i.e. `match` is wider than `defaultBindings`.
 *
 * The spec for this phase named nine of them. Measuring the real matchers
 * (rather than trusting that list) found two more families with the same
 * defect: the audio-delay trio (`audioDelayModifier` checks ctrl/alt but never
 * Shift) and both queue chords (`noModifiers` / `commandModifier` likewise).
 * They are listed here so the count is complete, not merely official.
 *
 * WHY the data does not adopt the shifted form: the matcher predates this phase
 * and the documented chord has always been the unshifted one. Encoding the
 * shifted variant would WIDEN the feature, which this phase may not do. The
 * tests below turn the leak from an accident into a decision.
 */
const SHIFT_TOLERANT_COMMANDS: readonly PlayerCommandId[] = [
  PLAYER_COMMAND_IDS.PLAYER_STOP,
  PLAYER_COMMAND_IDS.PLAYER_PREVIOUS,
  PLAYER_COMMAND_IDS.PLAYER_NEXT,
  PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
  PLAYER_COMMAND_IDS.PLAYER_MUTE,
  PLAYER_COMMAND_IDS.PLAYER_ASPECT_CYCLE,
  PLAYER_COMMAND_IDS.PLAYER_DEINTERLACE_CYCLE,
  PLAYER_COMMAND_IDS.PLAYER_MEDIA_INFO,
  PLAYER_COMMAND_IDS.PLAYER_AB_LOOP,
  PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_DOWN,
  PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_UP,
  PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_RESET,
  PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE,
];

/**
 * `PLAY_PAUSE` has the same widened matcher (`noModifiers` + `" "`, no Shift
 * check). It is held out of the list above only because its key is the space
 * bar rather than a letter; the quirk test below covers it explicitly.
 */
const SHIFT_TOLERANT_SPACE_COMMAND = PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE;

function commandFor(id: PlayerCommandId): PlayerCommand {
  const command = PLAYER_COMMANDS.find((candidate) => candidate.id === id);
  if (command === undefined) throw new Error(`Unknown command id: ${id}`);
  return command;
}

describe("defaultBindings — every declared chord really fires its matcher", () => {
  it.each(PLAYER_COMMANDS.map((command) => [command.id, command] as const))(
    "%s: match() accepts every default binding",
    (id, command) => {
      for (const binding of bindingListOf(command)) {
        expect(
          command.match(eventFor(binding)),
          `${id} must match ${formatBindings([binding])}`,
        ).toBe(true);
      }
    },
  );

  it("declares at least one binding for every command that displays a shortcut", () => {
    for (const command of PLAYER_COMMANDS) {
      if (command.shortcut === "") continue;
      expect(
        bindingListOf(command).length,
        `${command.id} displays "${command.shortcut}"`,
      ).toBeGreaterThan(0);
    }
  });
});

describe("defaultBindings — a matcher is never a catch-all", () => {
  it.each(PLAYER_COMMANDS.map((command) => [command.id, command] as const))(
    "%s: match() rejects chords it does not declare",
    (id, command) => {
      for (const probe of UNUSED_PROBE_CHORDS) {
        expect(
          command.match(new KeyboardEvent("keydown", probe)),
          `${id} must reject ${String(probe.key)}`,
        ).toBe(false);
      }
    },
  );
});

describe("defaultBindings — the data itself is well formed", () => {
  it("every binding is a legal user choice (<= 3 keys, no bare modifier)", () => {
    for (const command of PLAYER_COMMANDS) {
      for (const binding of bindingListOf(command)) {
        expect(isBindingShapeValid(binding), command.id).toBe(true);
      }
    }
  });

  it("no binding carries a Meta field — the shape forbids it structurally", () => {
    const allowed = new Set(["key", "ctrl", "shift", "alt"]);
    for (const command of PLAYER_COMMANDS) {
      for (const binding of bindingListOf(command)) {
        for (const field of Object.keys(binding)) {
          expect(allowed.has(field), `${command.id} has field ${field}`).toBe(
            true,
          );
        }
      }
    }
  });

  it("one chord belongs to at most one command", () => {
    for (const [index, left] of PLAYER_COMMANDS.entries()) {
      for (const right of PLAYER_COMMANDS.slice(index + 1)) {
        const leftBindings = bindingListOf(left);
        const rightBindings = bindingListOf(right);
        for (const a of leftBindings) {
          for (const b of rightBindings) {
            expect(
              sameBinding(a, b),
              `${left.id} (${formatBindings([a])}) collides with ${right.id}`,
            ).toBe(false);
          }
        }
      }
    }
  });
});

describe("defaultBindings — display contract", () => {
  it("formatBindings mirrors the shortcut label in both directions", () => {
    for (const command of PLAYER_COMMANDS) {
      const bindings = bindingListOf(command);
      const label = formatBindings(bindings);
      if (command.shortcut === "") {
        // No display label means no chord: an unbound command must not smuggle
        // a hidden binding in through the data.
        expect(bindings, `${command.id} shows no shortcut`).toHaveLength(0);
        expect(label).toBe("");
      } else {
        expect(label, `${command.id} shows "${command.shortcut}"`).not.toBe("");
      }
    }
  });

  it("the aliased and multi-spelling commands render every slot they accept", () => {
    // Ordered the way the command displays them: canonical chord first.
    expect(
      formatBindings(
        bindingListOf(commandFor(PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE)),
      ),
    ).toBe("F8 / Ctrl+Q");
    expect(
      formatBindings(
        bindingListOf(commandFor(PLAYER_COMMAND_IDS.PLAYER_VOLUME_UP)),
      ),
    ).toBe("\u2191 / Ctrl+\u2191");
    expect(
      formatBindings(
        bindingListOf(commandFor(PLAYER_COMMAND_IDS.PLAYER_ZOOM_IN)),
      ),
    ).toBe("Ctrl+= / Ctrl+Shift++");
  });
});

describe("defaultBindings — registry coverage", () => {
  it("every declared command id is implemented exactly once", () => {
    const declared = Object.values(PLAYER_COMMAND_IDS);
    const implemented = PLAYER_COMMANDS.map((command) => command.id);
    expect(new Set(implemented).size).toBe(implemented.length);
    expect(new Set(implemented)).toEqual(new Set(declared));
  });

  it("exactly one command is system-locked, and it is PIP", () => {
    const locked = PLAYER_COMMANDS.filter(
      (command) => command.systemLocked === true,
    );
    expect(locked.map((command) => command.id)).toEqual([
      PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE,
    ]);
  });
});

describe("Shift tolerance is documented, not accidental", () => {
  for (const id of SHIFT_TOLERANT_COMMANDS) {
    it(`${id} documents that Shift+<key> also matches today (the matcher does not check shift)`, () => {
      const command = commandFor(id);
      const bindings = bindingListOf(command);
      expect(bindings.length).toBeGreaterThan(0);
      for (const binding of bindings) {
        // The data stays the NARROW, documented chord: never shifted. Adding
        // `shift: true` here would widen the feature instead of recording it.
        expect(binding.shift).not.toBe(true);
        // ...while the matcher, which predates this data, accepts the shift.
        expect(
          command.match(eventFor(binding)),
          `${id} must match ${formatBindings([binding])}`,
        ).toBe(true);
        expect(
          command.match(shiftHeldEvent(binding)),
          `${id} must also match Shift+${formatBindings([binding])}`,
        ).toBe(true);
      }
    });
  }

  it(`${SHIFT_TOLERANT_SPACE_COMMAND} documents that Shift+Space also matches today`, () => {
    const command = commandFor(SHIFT_TOLERANT_SPACE_COMMAND);
    const bindings = bindingListOf(command);
    expect(bindings).toEqual([{ key: "Space" }]);
    const plainSpace = new KeyboardEvent("keydown", { key: " " });
    const shiftedSpace = new KeyboardEvent("keydown", {
      key: " ",
      shiftKey: true,
    });
    expect(command.match(plainSpace)).toBe(true);
    expect(command.match(shiftedSpace)).toBe(true);
  });

  it("no OTHER command silently gained a Shift-tolerant matcher", () => {
    // The list above is an INVENTORY, not an approximation: if a future matcher
    // drops its Shift check (or a new command forgets one), the leak shows up
    // here instead of quietly reaching the settings screen.
    const declared = new Set<string>([
      ...SHIFT_TOLERANT_COMMANDS,
      SHIFT_TOLERANT_SPACE_COMMAND,
    ]);
    const undeclared: string[] = [];
    for (const command of PLAYER_COMMANDS) {
      if (declared.has(command.id)) continue;
      const bindings = bindingListOf(command);
      for (const binding of bindings) {
        // A binding that ALREADY declares shift is not a leak: Shift is part of
        // the documented chord.
        if (binding.shift === true) continue;
        const shifted = shiftHeldEvent(binding);
        if (!command.match(shifted)) continue;
        // Nor is a shifted spelling that the command DECLARES separately —
        // ZOOM_IN lists both Ctrl+= and Ctrl+Shift++ on purpose, and the
        // shifted event of the first IS the second binding.
        const covered = bindings.some((candidate) =>
          sameBinding(candidate, {
            key: shifted.key,
            ctrl: binding.ctrl === true ? true : undefined,
            shift: true,
            alt: binding.alt === true ? true : undefined,
          }),
        );
        if (!covered)
          undeclared.push(`${command.id} (${formatBindings([binding])})`);
      }
    }
    expect(undeclared).toEqual([]);
  });
});

describe("chords whose real event spelling differs from the stored token", () => {
  it("ZOOM_IN accepts both Ctrl+= and the real Ctrl+Shift+= event", () => {
    const command = commandFor(PLAYER_COMMAND_IDS.PLAYER_ZOOM_IN);
    expect(
      command.match(new KeyboardEvent("keydown", { key: "=", ctrlKey: true })),
    ).toBe(true);
    // Shift+= reports "+" on a US layout; a binding without `shift` would
    // describe a chord the browser never emits.
    expect(
      command.match(
        new KeyboardEvent("keydown", {
          key: "+",
          ctrlKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(true);
  });

  it("PIP_TOGGLE accepts Ctrl+P and still rejects Meta+P", () => {
    const command = commandFor(PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE);
    expect(
      command.match(new KeyboardEvent("keydown", { key: "p", ctrlKey: true })),
    ).toBe(true);
    expect(
      command.match(
        new KeyboardEvent("keydown", {
          key: "p",
          metaKey: true,
          ctrlKey: true,
        }),
      ),
    ).toBe(false);
  });

  it("QUEUE_TOGGLE accepts the canonical F8 and the Ctrl+Q alias", () => {
    const command = commandFor(PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE);
    expect(command.match(new KeyboardEvent("keydown", { key: "F8" }))).toBe(
      true,
    );
    expect(
      command.match(new KeyboardEvent("keydown", { key: "q", ctrlKey: true })),
    ).toBe(true);
  });

  it("PLAYMODE_CYCLE is bindable but deliberately unbound", () => {
    const command = commandFor(PLAYER_COMMAND_IDS.PLAYER_PLAYMODE_CYCLE);
    expect(command.defaultBindings).toEqual([]);
    for (const probe of UNUSED_PROBE_CHORDS) {
      expect(command.match(new KeyboardEvent("keydown", probe))).toBe(false);
    }
    expect(command.match(new KeyboardEvent("keydown", { key: " " }))).toBe(
      false,
    );
  });

  it("SHUFFLE (Ctrl+Shift+S) and SNAPSHOT (Ctrl+S) never collide", () => {
    const shuffle = commandFor(PLAYER_COMMAND_IDS.PLAYER_SHUFFLE);
    const snapshot = commandFor(PLAYER_COMMAND_IDS.PLAYER_SNAPSHOT);
    const ctrlShiftS = new KeyboardEvent("keydown", {
      key: "S",
      ctrlKey: true,
      shiftKey: true,
    });
    const ctrlS = new KeyboardEvent("keydown", { key: "s", ctrlKey: true });
    expect(shuffle.match(ctrlShiftS)).toBe(true);
    expect(snapshot.match(ctrlShiftS)).toBe(false);
    expect(snapshot.match(ctrlS)).toBe(true);
    expect(shuffle.match(ctrlS)).toBe(false);
  });
});
