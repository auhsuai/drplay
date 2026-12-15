import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeyBinding } from "./binding";

/**
 * The reserved set is built ONCE at import time from `import.meta.env.DEV`, so
 * the only way to observe both environments is to rebuild the module graph.
 * Vitest's `vi.stubEnv("DEV", …)` rewrites `import.meta.env.DEV`, which makes
 * this the same switch the bundler flips at build time.
 */
type ReservedModule = typeof import("./reserved");

async function loadReserved(isDev: boolean): Promise<ReservedModule> {
  vi.resetModules();
  vi.stubEnv("DEV", isDev);
  return import("./reserved");
}

function find(reserved: ReservedModule, binding: KeyBinding) {
  return reserved.findReservedChord(binding);
}

const ESCAPE: KeyBinding = { key: "Escape" };
const TAB: KeyBinding = { key: "Tab" };
const PLAIN_F5: KeyBinding = { key: "F5" };
const CTRL_F: KeyBinding = { key: "f", ctrl: true };
const CTRL_D: KeyBinding = { key: "d", ctrl: true };
const PLAIN_BACKSPACE: KeyBinding = { key: "Backspace" };
const CTRL_A: KeyBinding = { key: "a", ctrl: true };

/** Reserved in every build: owned by a surface that never goes through the registry. */
const ALWAYS_RESERVED: readonly KeyBinding[] = [
  ESCAPE,
  TAB,
  PLAIN_F5,
  CTRL_F,
  CTRL_D,
  PLAIN_BACKSPACE,
  CTRL_A,
];

/** Dev tooling only: dead chords in a packaged build, so bindable there. */
const DEV_ONLY_RESERVED: readonly KeyBinding[] = [
  { key: "F12" },
  { key: "i", ctrl: true, shift: true },
  { key: "j", ctrl: true, shift: true },
  { key: "u", ctrl: true },
  { key: "d", ctrl: true, shift: true },
];

const ALL_RESERVED: readonly KeyBinding[] = [
  ...ALWAYS_RESERVED,
  ...DEV_ONLY_RESERVED,
];

afterEach(() => {
  // Without this the stubbed DEV leaks into every later test file that imports
  // reserved.ts, silently flipping production/dev behaviour.
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("RESERVED_CHORDS — dev build", () => {
  it("contains the always chords plus the dev-tooling chords", async () => {
    const { RESERVED_CHORDS } = await loadReserved(true);
    expect(RESERVED_CHORDS).toHaveLength(
      ALWAYS_RESERVED.length + DEV_ONLY_RESERVED.length,
    );
    for (const binding of ALL_RESERVED) {
      const entry = RESERVED_CHORDS.find(
        (candidate) =>
          candidate.binding.key === binding.key &&
          (candidate.binding.ctrl ?? false) === (binding.ctrl ?? false) &&
          (candidate.binding.shift ?? false) === (binding.shift ?? false) &&
          (candidate.binding.alt ?? false) === (binding.alt ?? false),
      );
      expect(
        entry,
        `missing reserved chord ${JSON.stringify(binding)}`,
      ).toBeDefined();
    }
  });

  it("reports every reserved chord", async () => {
    const reserved = await loadReserved(true);
    for (const binding of ALL_RESERVED) {
      expect(find(reserved, binding), JSON.stringify(binding)).not.toBeNull();
    }
  });
});

describe("RESERVED_CHORDS — production build", () => {
  it("drops the dev-tooling chords entirely", async () => {
    const { RESERVED_CHORDS } = await loadReserved(false);
    expect(RESERVED_CHORDS).toHaveLength(ALWAYS_RESERVED.length);
    // Absent, not filtered: no entry may still carry the devOnly marker.
    expect(RESERVED_CHORDS.every((entry) => entry.devOnly !== true)).toBe(true);
  });

  it("does not report any dev-tooling chord", async () => {
    const reserved = await loadReserved(false);
    for (const binding of DEV_ONLY_RESERVED) {
      expect(find(reserved, binding), JSON.stringify(binding)).toBeNull();
    }
  });

  it("still reports every always-reserved chord", async () => {
    const reserved = await loadReserved(false);
    for (const binding of ALWAYS_RESERVED) {
      expect(find(reserved, binding), JSON.stringify(binding)).not.toBeNull();
    }
  });

  it("differs in length from the dev build, so a broken gate cannot pass", async () => {
    const prod = await loadReserved(false);
    const prodCount = prod.RESERVED_CHORDS.length;
    const dev = await loadReserved(true);
    const devCount = dev.RESERVED_CHORDS.length;
    expect(prodCount).toBe(ALWAYS_RESERVED.length);
    expect(devCount).toBe(ALWAYS_RESERVED.length + DEV_ONLY_RESERVED.length);
    expect(devCount).not.toBe(prodCount);
    expect(devCount - prodCount).toBe(DEV_ONLY_RESERVED.length);
  });
});

describe("reserved — reason and reasonKey metadata", () => {
  it("gives every entry a reason matched by its reasonKey", async () => {
    const { RESERVED_CHORDS } = await loadReserved(true);
    for (const entry of RESERVED_CHORDS) {
      // The toast lookup is `reasonKey`; it must mirror `reason` so the two can
      // never drift apart.
      expect(entry.reasonKey).toBe(
        `shortcuts.reserved.${entry.reason.replace(/-/g, "_")}`,
      );
    }
  });

  it("covers every reason, with devtools shared by its three chords", async () => {
    const { RESERVED_CHORDS } = await loadReserved(true);
    const reasons = RESERVED_CHORDS.map((entry) => entry.reason);
    // "devtools" is the one reason that legitimately repeats: F12,
    // Ctrl+Shift+I and Ctrl+Shift+J are three chords for one feature.
    const nonDevtoolsReasons = reasons.filter(
      (reason) => reason !== "devtools",
    );
    expect(new Set(nonDevtoolsReasons).size).toBe(nonDevtoolsReasons.length);
    expect(reasons.filter((reason) => reason === "devtools")).toHaveLength(3);
    expect(new Set(reasons)).toEqual(
      new Set([
        "app-reload",
        "devtools",
        "view-source",
        "overlay-close",
        "focus-traversal",
        "search-focus",
        "search-scope",
        "navigate-back",
        "select-all",
        "debug-panel",
      ]),
    );
    expect([...reasons]).toEqual([
      "overlay-close",
      "focus-traversal",
      "app-reload",
      "search-focus",
      "search-scope",
      "navigate-back",
      "select-all",
      "devtools",
      "devtools",
      "devtools",
      "view-source",
      "debug-panel",
    ]);
  });

  it("marks exactly the dev-tooling entries as devOnly", async () => {
    const { RESERVED_CHORDS } = await loadReserved(true);
    const flagged = RESERVED_CHORDS.filter((entry) => entry.devOnly === true);
    expect(flagged).toHaveLength(DEV_ONLY_RESERVED.length);
    expect(flagged.map((entry) => entry.reason)).toEqual([
      "devtools",
      "devtools",
      "devtools",
      "view-source",
      "debug-panel",
    ]);
  });

  it("never lists the same chord twice", async () => {
    const { RESERVED_CHORDS } = await loadReserved(true);
    const rendered = RESERVED_CHORDS.map(
      (entry) =>
        `${entry.binding.key}|${String(entry.binding.ctrl ?? false)}|${String(
          entry.binding.shift ?? false,
        )}|${String(entry.binding.alt ?? false)}`,
    );
    expect(new Set(rendered).size).toBe(rendered.length);
  });
});

describe("reserved — exact chord shapes", () => {
  it("reserves a plain F5 but not the F5 variants", async () => {
    const reserved = await loadReserved(true);
    expect(find(reserved, PLAIN_F5)).not.toBeNull();
    // The Rust classifier passes Shift+F5 / Ctrl+F5 through untouched, so a
    // command may claim them without breaking the reload flow.
    expect(find(reserved, { key: "F5", shift: true })).toBeNull();
    expect(find(reserved, { key: "F5", ctrl: true })).toBeNull();
    expect(find(reserved, { key: "F5", alt: true })).toBeNull();
  });

  it("reserves a plain Backspace but not the modifier variants", async () => {
    const reserved = await loadReserved(true);
    expect(find(reserved, PLAIN_BACKSPACE)).not.toBeNull();
    // Backspace owners already bail out on modifiers (useMainContentKeyboard,
    // HomeTab), so Ctrl+Backspace is free to bind.
    expect(find(reserved, { key: "Backspace", ctrl: true })).toBeNull();
    expect(find(reserved, { key: "Backspace", shift: true })).toBeNull();
    expect(find(reserved, { key: "Backspace", alt: true })).toBeNull();
  });

  it("keeps Ctrl+D always reserved and Ctrl+Shift+D dev-only", async () => {
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    expect(find(dev, CTRL_D)?.reason).toBe("search-scope");
    expect(find(prod, CTRL_D)?.reason).toBe("search-scope");
    expect(find(dev, { key: "d", ctrl: true, shift: true })?.reason).toBe(
      "debug-panel",
    );
    expect(find(prod, { key: "d", ctrl: true, shift: true })).toBeNull();
  });

  it("keeps Ctrl+F reserved in both builds", async () => {
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    expect(find(dev, CTRL_F)?.reason).toBe("search-focus");
    expect(find(prod, CTRL_F)?.reason).toBe("search-focus");
    // Ctrl+Shift+F is a different chord and stays bindable.
    expect(find(prod, { key: "f", ctrl: true, shift: true })).toBeNull();
  });

  it("keeps Ctrl+A reserved in both builds and leaves other A chords bindable", async () => {
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    expect(find(dev, CTRL_A)?.reason).toBe("select-all");
    expect(find(prod, CTRL_A)?.reason).toBe("select-all");
    // CapsLock reports the upper-case key; the canonical binding still matches.
    expect(find(prod, { key: "A", ctrl: true })?.reason).toBe("select-all");
    expect(find(prod, { key: "a" })).toBeNull();
    expect(find(prod, { key: "a", ctrl: true, shift: true })).toBeNull();
    expect(find(prod, { key: "a", ctrl: true, alt: true })).toBeNull();
  });

  it("keeps Escape and Tab reserved in both builds", async () => {
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    expect(find(dev, ESCAPE)?.reason).toBe("overlay-close");
    expect(find(prod, ESCAPE)?.reason).toBe("overlay-close");
    expect(find(dev, TAB)?.reason).toBe("focus-traversal");
    expect(find(prod, TAB)?.reason).toBe("focus-traversal");
  });

  it("accepts the raw space character as an equivalent of the Space token", async () => {
    // sameBinding normalises both sides, so a hand-built binding still resolves.
    const reserved = await loadReserved(true);
    expect(find(reserved, { key: "Space" })).toBeNull();
    expect(find(reserved, { key: " " })).toBeNull();
  });
});

describe("reserved — Enter is the skip-segment binding", () => {
  it("never reserves Enter, in either build", async () => {
    // Locked decision #2: the skip-segment command owns Enter and the user may
    // rebind it, because no other surface hardcodes it.
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    expect(find(dev, { key: "Enter" })).toBeNull();
    expect(find(prod, { key: "Enter" })).toBeNull();
    expect(find(dev, { key: "Enter", ctrl: true })).toBeNull();
    expect(find(dev, { key: "Enter", shift: true })).toBeNull();
  });
});

describe("reserved — arbitrary chords stay bindable", () => {
  it("does not reserve an unused chord", async () => {
    const dev = await loadReserved(true);
    const prod = await loadReserved(false);
    for (const reserved of [dev, prod]) {
      expect(find(reserved, { key: "k", ctrl: true, alt: true })).toBeNull();
      expect(find(reserved, { key: "F9" })).toBeNull();
      expect(find(reserved, { key: "q", ctrl: true })).toBeNull();
      expect(find(reserved, { key: "r", ctrl: true })).toBeNull();
    }
  });
});
