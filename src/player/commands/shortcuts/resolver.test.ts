// @vitest-environment jsdom
/**
 * The resolver is where a stored choice becomes a keystroke, so these tests pin
 * the three things that can silently break a rebind:
 *
 *  - with NO overrides, every chord behaves exactly as the old matcher-only
 *    resolver (a rebind feature must not disturb anyone who never rebinds);
 *  - with an override, `command.match` is skipped for that command — that is
 *    what makes the old chord stop firing and an explicit `[]` mean "unbound";
 *  - the guards that predate this phase (editable focus, held-key repeat) still
 *    hold on BOTH passes.
 *
 * jsdom because the resolver reads `document.activeElement`; storage is mocked
 * so `commitOverrides` is deterministic and never touches a real Storage.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { writeMock, readMock } = vi.hoisted(() => ({
  writeMock: vi.fn<(next: unknown) => boolean>(() => true),
  readMock: vi.fn<() => Record<string, readonly { key: string }[]>>(() => ({})),
}));

vi.mock("./storage", () => ({
  readShortcutOverrides: readMock,
  writeShortcutOverrides: writeMock,
}));

import { PLAYER_COMMAND_IDS } from "../ids";
import { findCommandForEvent, shortcutFor } from "../registry";
import { __resetOverridesForTest, commitOverrides } from "./activeOverrides";

const {
  PLAYER_PLAY_PAUSE,
  PLAYER_STOP,
  PLAYER_QUEUE_TOGGLE,
  PLAYER_SHUFFLE,
  PLAYER_SNAPSHOT,
  PLAYER_ZOOM_IN,
  PLAYER_PIP_TOGGLE,
  PLAYER_MUTE,
  PLAYER_VOLUME_UP,
  PLAYER_PLAYMODE_CYCLE,
  PLAYER_SEEK_FORWARD_5,
} = PLAYER_COMMAND_IDS;

function keydown(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, ...init });
}

function idFor(key: string, init: KeyboardEventInit = {}): string | undefined {
  return findCommandForEvent(keydown(key, init))?.id;
}

beforeEach(() => {
  __resetOverridesForTest();
  writeMock.mockReset();
  writeMock.mockReturnValue(true);
  readMock.mockReset();
  readMock.mockReturnValue({});
  document.body.innerHTML = "";
});

describe("no overrides — the pre-rebind behaviour is untouched", () => {
  it.each<[string, KeyboardEventInit, string]>([
    [" ", {}, PLAYER_PLAY_PAUSE],
    ["s", {}, PLAYER_STOP],
    ["F8", {}, PLAYER_QUEUE_TOGGLE],
    ["q", { ctrlKey: true }, PLAYER_QUEUE_TOGGLE],
    ["s", { ctrlKey: true, shiftKey: true }, PLAYER_SHUFFLE],
    ["s", { ctrlKey: true }, PLAYER_SNAPSHOT],
    ["=", { ctrlKey: true }, PLAYER_ZOOM_IN],
    // A US layout reports Ctrl+Shift+= as key "+" WITH `shiftKey`; the data
    // declares both spellings, so the second one must resolve too.
    ["+", { ctrlKey: true, shiftKey: true }, PLAYER_ZOOM_IN],
    ["p", { ctrlKey: true }, PLAYER_PIP_TOGGLE],
  ])("still resolves %o %o -> %s", (key, init, expected) => {
    expect(idFor(key, init)).toBe(expected);
  });

  it("still leaves Meta+P unbound (the OS owns Cmd chords)", () => {
    expect(idFor("p", { metaKey: true })).toBeUndefined();
  });
});

describe("an override replaces the whole chord list", () => {
  it("moves STOP to F9 and makes s / Shift+S stop acting", () => {
    commitOverrides({ [PLAYER_STOP]: [{ key: "F9" }] });

    expect(idFor("F9")).toBe(PLAYER_STOP);

    // Documented behaviour change: the matcher is no longer consulted for an
    // overridden command, so the old default chord goes dead rather than
    // firing alongside the new one.
    expect(idFor("s")).toBeUndefined();
    expect(idFor("S")).toBeUndefined();
  });

  it("a Shift-tolerant command stops accepting Shift once it is rebound", () => {
    // PLAYER_MUTE's matcher is `noModifiers` + "m" and never checks Shift, so
    // Shift+M mutes TODAY (pinned as an inventory entry in
    // consistency.test.ts). Resolved bindings are compared with EXACT modifier
    // equality, so once MUTE is rebound the undocumented shifted variant stops
    // working: rebinding a Shift-tolerant command costs the user that leak.
    expect(idFor("M")).toBe(PLAYER_MUTE);
    expect(idFor("m")).toBe(PLAYER_MUTE);

    commitOverrides({ [PLAYER_MUTE]: [{ key: "F9" }] });

    expect(idFor("F9")).toBe(PLAYER_MUTE);
    expect(idFor("m")).toBeUndefined();
    expect(idFor("M")).toBeUndefined();
  });

  it("an explicit empty array makes the command unreachable by keyboard", () => {
    commitOverrides({ [PLAYER_MUTE]: [] });

    expect(idFor("m")).toBeUndefined();
    expect(idFor("M")).toBeUndefined();
    expect(idFor("m", { ctrlKey: true })).toBeUndefined();
    // Nothing else claims plain "m", so MUTE is fully unbound until the user
    // adds a chord back.
    expect(shortcutFor(PLAYER_MUTE)).toBe("");
  });
});

describe("Pass A (overridden commands) wins over Pass B (defaults)", () => {
  it("a STOP override on Ctrl+S takes the chord from SNAPSHOT's default", () => {
    // Write-time validation (`findBindingOwner`) rejects this, so it cannot be
    // produced by the settings screen. A stale or hand-imported payload still
    // can, and the resolver is defensive: the user's explicit choice must beat
    // the default it shadows instead of losing to declaration order.
    commitOverrides({ [PLAYER_STOP]: [{ key: "s", ctrl: true }] });

    expect(idFor("s", { ctrlKey: true })).toBe(PLAYER_STOP);
    // SNAPSHOT itself has no override, so it is still scanned by `match` in
    // Pass B — it simply never gets the first look at Ctrl+S.
    expect(idFor("s", { ctrlKey: true, shiftKey: true })).toBe(PLAYER_SHUFFLE);
  });
});

describe("the repeat guard survives both passes", () => {
  it("a held key on a non-repeatable command resolves to nothing", () => {
    expect(idFor(" ", { repeat: true })).toBeUndefined();
    expect(idFor("F8", { repeat: true })).toBeUndefined();
  });

  it("a held key on a non-repeatable OVERRIDDEN command resolves to nothing", () => {
    commitOverrides({ [PLAYER_STOP]: [{ key: "F9" }] });
    expect(idFor("F9", { repeat: true })).toBeUndefined();
  });

  it("still fires for a repeatable command", () => {
    expect(idFor("ArrowUp", { repeat: true })).toBe(PLAYER_VOLUME_UP);
    expect(idFor("ArrowUp", { ctrlKey: true, repeat: true })).toBe(
      PLAYER_VOLUME_UP,
    );
  });
});

describe("editable focus still swallows everything", () => {
  it("resolves normally with no editable element focused", () => {
    expect(document.activeElement).toBe(document.body);
    expect(idFor(" ")).toBe(PLAYER_PLAY_PAUSE);
  });

  it("resolves nothing while an input holds focus — even an overridden chord", () => {
    commitOverrides({ [PLAYER_STOP]: [{ key: "F9" }] });

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    expect(idFor(" ")).toBeUndefined();
    expect(idFor("F9")).toBeUndefined();
    expect(idFor("s", { ctrlKey: true })).toBeUndefined();
  });
});

describe("shortcutFor reads the live snapshot", () => {
  it("keeps the curated label until the command is actually overridden", () => {
    // The registry's own label is richer than a chord list can be: the six seek
    // rows read "→ 5s" / "Shift+↑ 60s", and QUEUE_TOGGLE advertises its
    // canonical chord only while the menu shows the alias separately. Deriving
    // the label for an untouched command would silently drop that detail for
    // every user who never rebinds.
    expect(shortcutFor(PLAYER_STOP)).toBe("S");
    expect(shortcutFor(PLAYER_QUEUE_TOGGLE)).toBe("F8");
    expect(shortcutFor(PLAYER_SEEK_FORWARD_5)).toBe("\u2192 5s");
  });

  it("shows the resolved chords once the command has an override", () => {
    commitOverrides({ [PLAYER_STOP]: [{ key: "F9" }] });
    expect(shortcutFor(PLAYER_STOP)).toBe("F9");

    // A multi-slot override renders every slot in order, joined with " / ".
    commitOverrides({ [PLAYER_STOP]: [{ key: "F9" }, { key: "F10" }] });
    expect(shortcutFor(PLAYER_STOP)).toBe("F9 / F10");

    // Untouched commands are unaffected: the snapshot is per command.
    expect(shortcutFor(PLAYER_QUEUE_TOGGLE)).toBe("F8");
  });

  it("renders an override on a command that had NO default chord", () => {
    expect(shortcutFor(PLAYER_PLAYMODE_CYCLE)).toBe("");
    commitOverrides({ [PLAYER_PLAYMODE_CYCLE]: [{ key: "F7" }] });
    expect(shortcutFor(PLAYER_PLAYMODE_CYCLE)).toBe("F7");
  });

  it("is empty for an explicit empty list, including the unbound command", () => {
    commitOverrides({ [PLAYER_STOP]: [] });
    expect(shortcutFor(PLAYER_STOP)).toBe("");
    expect(shortcutFor(PLAYER_PLAYMODE_CYCLE)).toBe("");
  });
});
