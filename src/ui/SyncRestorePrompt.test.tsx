// @vitest-environment jsdom
import "fake-indexeddb/auto";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The prompt is the only place a fresh install asks about the cloud copy, so
 * these tests are about the GATES (which run is even allowed to ask) and about
 * the two answers actually being persisted per account.
 *
 * The probe and the runner are stubbed at their module boundary: the network and
 * the engine have their own suites, and a real cycle here would need the Worker.
 */

const restoreProbe = vi.hoisted(() => ({ probeCloudForRestore: vi.fn() }));
vi.mock("../utils/sync/syncRestore", () => restoreProbe);

const runner = vi.hoisted(() => ({ runCycle: vi.fn() }));
vi.mock("../utils/sync/syncRunner", () => runner);

vi.mock("react-i18next", () => {
  // Resolve against the shipped en resources so the assertions read real copy.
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
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number>) => {
        const resolved = resolveKey(key) ?? key;
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
    // `utils/sync/syncSettings` imports the real i18n instance (it applies a
    // synced language), so the stub must offer a plugin-shaped object.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

import en from "../locales/en/translation.json";
// Aliased: the bare name `vi` is vitest's own export in this file.
import viTranslation from "../locales/vi/translation.json";
import { SYNC_ENABLED_KEY, setSyncEnabled } from "../utils/sync/syncSettings";
import { readRestoreAnswer, writeRestoreAnswer } from "../utils/sync/syncState";
import { USER_EMAIL_KEY } from "../utils/storageKeys";
import {
  SYNC_RESTORE_COUNTDOWN_SECONDS,
  SyncRestorePrompt,
} from "./SyncRestorePrompt";

const EMAIL = "owner@example.com";
const TOKEN = "test-access-token";
const ISO = "2026-06-02T10:00:00.000Z";

function signIn(email: string = EMAIL): void {
  localStorage.setItem(USER_EMAIL_KEY, email);
}

/** Let the probe's promise resolve and React commit the result. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

/** One act per second: each tick reschedules from an effect. */
function finishCountdown(): void {
  for (let index = 0; index < SYNC_RESTORE_COUNTDOWN_SECONDS; index++) {
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  restoreProbe.probeCloudForRestore.mockResolvedValue({
    status: "found",
    latestUpdatedAt: ISO,
  });
  runner.runCycle.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SyncRestorePrompt gates", () => {
  it("asks the cloud and shows the dialog with the account and last sync", async () => {
    signIn();
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(restoreProbe.probeCloudForRestore).toHaveBeenCalledTimes(1);
    expect(restoreProbe.probeCloudForRestore).toHaveBeenCalledWith(TOKEN);
    expect(
      screen.getByRole("dialog", { name: "Sync data found" }),
    ).toBeTruthy();

    const expectedBody = en.sync_restore.body
      .replace("{{email}}", EMAIL)
      .replace("{{time}}", new Date(ISO).toLocaleString());
    expect(screen.getByText(expectedBody)).toBeTruthy();

    expect(
      screen.getByRole("button", { name: "Sync this data (5)" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Later" })).toBeDisabled();
  });

  it("falls back to the 'unknown' copy when the stamp cannot be read", async () => {
    signIn();
    restoreProbe.probeCloudForRestore.mockResolvedValue({
      status: "found",
      latestUpdatedAt: null,
    });
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    const expectedBody = en.sync_restore.body
      .replace("{{email}}", EMAIL)
      .replace("{{time}}", en.sync_restore.unknown_time);
    expect(screen.getByText(expectedBody)).toBeTruthy();
  });

  it("stays silent when the cloud is empty", async () => {
    signIn();
    restoreProbe.probeCloudForRestore.mockResolvedValue({ status: "empty" });
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readRestoreAnswer(EMAIL)).toBeNull();
  });

  it("stays silent on a probe failure and asks again next launch", async () => {
    signIn();
    restoreProbe.probeCloudForRestore.mockResolvedValue({ status: "failure" });
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(screen.queryByRole("dialog")).toBeNull();
    // Nothing was answered: the next launch must retry the probe.
    expect(readRestoreAnswer(EMAIL)).toBeNull();
  });

  it("never asks when sync is already on", async () => {
    signIn();
    setSyncEnabled(true);
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(restoreProbe.probeCloudForRestore).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never asks twice for the same account", async () => {
    signIn();
    writeRestoreAnswer(EMAIL, "later");
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(restoreProbe.probeCloudForRestore).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ignores the signed-out 'default' sentinel", async () => {
    // No USER_EMAIL_KEY: getCurrentUserEmail() reports the default sentinel.
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    expect(restoreProbe.probeCloudForRestore).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not probe while hidden or without a token", async () => {
    signIn();
    render(<SyncRestorePrompt token={TOKEN} visible={false} />);
    await flush();
    expect(restoreProbe.probeCloudForRestore).not.toHaveBeenCalled();
    cleanup();

    render(<SyncRestorePrompt token={null} visible={true} />);
    await flush();
    expect(restoreProbe.probeCloudForRestore).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("SyncRestorePrompt answers", () => {
  it("turns sync on, runs one cycle and remembers 'sync'", async () => {
    signIn();
    vi.useFakeTimers();
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();
    finishCountdown();

    fireEvent.click(screen.getByRole("button", { name: "Sync this data" }));
    await flush();

    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
    expect(runner.runCycle).toHaveBeenCalledTimes(1);
    expect(runner.runCycle).toHaveBeenCalledWith("both", TOKEN);
    expect(readRestoreAnswer(EMAIL)).toBe("sync");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps sync off and remembers 'later'", async () => {
    signIn();
    vi.useFakeTimers();
    render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();
    finishCountdown();

    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await flush();

    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBeNull();
    expect(runner.runCycle).not.toHaveBeenCalled();
    expect(readRestoreAnswer(EMAIL)).toBe("later");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops a pending candidate when the account changes", async () => {
    signIn(EMAIL);
    restoreProbe.probeCloudForRestore
      .mockResolvedValueOnce({ status: "found", latestUpdatedAt: ISO })
      // The new account has nothing on the cloud.
      .mockResolvedValueOnce({ status: "empty" });
    const view = render(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();
    expect(screen.getByRole("dialog")).toBeTruthy();

    signIn("other@example.com");
    view.rerender(<SyncRestorePrompt token={TOKEN} visible={true} />);
    await flush();

    // The previous account's dialog must not be shown under the new account.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readRestoreAnswer(EMAIL)).toBeNull();
  });
});

describe("sync_restore locale parity", () => {
  it("declares the same non-empty keys in both locales", () => {
    const enBlock = en.sync_restore as Record<string, unknown>;
    const viBlock = viTranslation.sync_restore as Record<string, unknown>;

    expect(Object.keys(enBlock).sort()).toEqual(Object.keys(viBlock).sort());
    for (const value of [
      ...Object.values(enBlock),
      ...Object.values(viBlock),
    ]) {
      expect(typeof value).toBe("string");
      expect((value as string).trim().length).toBeGreaterThan(0);
    }
  });
});
