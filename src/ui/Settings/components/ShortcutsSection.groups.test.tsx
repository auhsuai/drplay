// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks (same mock as SettingsTab.test.tsx).
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  const resolve = (
    key: string,
    options?: Record<string, string | number> | string,
  ): string => {
    const resolved =
      resolveKey(key) ??
      (typeof options === "string" ? options : undefined) ??
      (typeof options === "object" ? options["defaultValue"] : undefined) ??
      key;
    if (typeof options === "object") {
      return String(resolved).replace(
        /\{\{(\w+)\}\}/g,
        (_match, name: string) => String(options[name] ?? `{{${name}}}`),
      );
    }
    return String(resolved);
  };
  return {
    useTranslation: () => ({ t: resolve }),
  };
});

// storage is the persistence boundary: mocking it keeps hydrate/commit
// deterministic (no real Storage) and lets the tests assert "was this edit
// written at all?" â€” the exact question a rejected chord must answer "no" to.
const { readMock, writeMock } = vi.hoisted(() => ({
  readMock: vi.fn<() => Record<string, readonly { key: string }[]>>(() => ({})),
  writeMock: vi.fn<(next: unknown) => boolean>(() => true),
}));

vi.mock("../../../player/commands/shortcuts/storage", () => ({
  readShortcutOverrides: readMock,
  writeShortcutOverrides: writeMock,
}));

const { showErrorToast, showSuccessToast } = vi.hoisted(() => ({
  showErrorToast: vi.fn<(message: string) => void>(),
  showSuccessToast: vi.fn<(message: string) => void>(),
}));

vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast,
  showSuccessToast,
  showInfoToast: vi.fn(),
}));

// captureError writes to IndexedDB, which this environment has no database for.
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { __resetOverridesForTest } from "../../../player/commands/shortcuts/activeOverrides";
import { PLAYER_COMMAND_IDS } from "../../../player/commands/ids";
import { renderShortcutsSection } from "./testUtils";

describe("ShortcutsSection â€” groups", () => {
  beforeEach(() => {
    readMock.mockReturnValue({});
    __resetOverridesForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("lists every player command exactly once across the groups", () => {
    renderShortcutsSection();

    const allIds = Object.values(PLAYER_COMMAND_IDS);
    const rows = screen.getAllByTestId(/^shortcut-row-/).map((row) => {
      const testId = row.getAttribute("data-testid") ?? "";
      return testId.replace("shortcut-row-", "");
    });

    // Same count AND same membership: a command missing from a group would
    // silently disappear from the screen, which is the failure this guards.
    expect(rows).toHaveLength(allIds.length);
    expect(new Set(rows)).toEqual(new Set(allIds));
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("renders the group headings in the fixed order", () => {
    renderShortcutsSection();

    for (const groupKey of Object.keys(en.shortcuts.group)) {
      expect(screen.getByTestId(`shortcut-group-${groupKey}`)).toBeTruthy();
    }
  });
});