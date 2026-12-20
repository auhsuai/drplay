// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import { markDirty, readDirtyFlags, writeSettingsSnapshot } from "../syncState";
import { WORKER, TOKEN, EMAIL, FakeWorker, SETTINGS_ONLY, HISTORY_ONLY, options, TRACK, requireSettingsDoc, requireEntry, clearDb } from "./engine.testUtils";
import type { CapturedError } from "./engine.testUtils";

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));
vi.mock("../../errorLog", () => ({ captureError: captureErrorMock }));
let worker: FakeWorker;
beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  worker = new FakeWorker();
  vi.stubGlobal("fetch", worker.fetch);
  __setSyncWorkerUrlForTests(WORKER);
});
afterEach(() => {
  __setSyncWorkerUrlForTests("");
  vi.unstubAllGlobals();
});

describe("robustness", () => {
  it("never rejects, and logs a classified failure", async () => {
    worker.failTransport = true;

    await expect(runSyncCycle(options())).resolves.toMatchObject({
      status: "offline",
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) => message.includes("sync-get-failed")),
    ).toBe(true);
    // No token in any logged line.
    expect(messages.every((message) => !message.includes(TOKEN))).toBe(true);
  });
});

describe("keepalive (the app is closing)", () => {
  /** The one allowlisted setting big enough to blow the keepalive quota. */
  const BIG_KEY = "drplay_skip_actions_v1";

  it("13. refuses a document over the keepalive quota, keeping it dirty", async () => {
    localStorage.setItem(BIG_KEY, "x".repeat(70_000));
    writeSettingsSnapshot({ [BIG_KEY]: "small" });
    markDirty("settings");

    const outcome = await runSyncCycle({
      ...options("push", SETTINGS_ONLY),
      keepalive: true,
    });

    expect(outcome.parts.settings).toBe("unchanged");
    expect(worker.putCalls).toBe(0);
    // The edit was NOT lost: the flag survives for the next real cycle.
    expect(readDirtyFlags().settings).toBe(true);
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes(`keepalive-skip-large-doc: kind=settings`),
      ),
    ).toBe(true);
  });

  it("still pushes a small document, and marks the request keepalive", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });

    const outcome = await runSyncCycle({
      ...options("both", SETTINGS_ONLY),
      keepalive: true,
    });

    expect(outcome.parts.settings).toBe("pushed");
    expect(worker.putCalls).toBe(1);
    expect(worker.keepaliveFlags.every((flag) => flag)).toBe(true);
  });

  it("does not gate anything when keepalive is not requested", async () => {
    localStorage.setItem(BIG_KEY, "x".repeat(70_000));
    writeSettingsSnapshot({ [BIG_KEY]: "small" });
    markDirty("settings");

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    expect(worker.putCalls).toBe(1);
    expect(readDirtyFlags().settings).toBe(false);
  });
});

describe("outcome branches (characterization)", () => {
  it("reports conflict when a settings push loses two CAS attempts", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.forcedPutStatuses.push(412, 412, 412);

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "conflict",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes("sync-push-conflict: kind=settings"),
      ),
    ).toBe(true);
  });

  it("reports conflict when a history push loses two CAS attempts", async () => {
    await db.recentTracks.put({
      id: "t1",
      userEmail: EMAIL,
      track: TRACK,
      createdAt: 1000,
      watchUpdatedAt: 2000,
      watchPosition: 42,
    });
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [],
      playCounts: [],
      folderVisits: [],
    });
    worker.forcedPutStatuses.push(412, 412, 412);

    const outcome = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(outcome).toEqual({
      status: "conflict",
      parts: { settings: "skipped", history: "failed", collections: "skipped" },
    });
    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      messages.some((message) =>
        message.includes("sync-push-conflict: kind=history-watch"),
      ),
    ).toBe(true);
  });

  it("reports unchanged when a pushed settings document equals remote", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    markDirty("settings");
    const remoteStamp = "2026-12-12T00:00:00.000Z";
    worker.seed("settings", {
      v: 1,
      updatedAt: remoteStamp,
      settings: { drplay_theme: { value: "dark", updatedAt: remoteStamp } },
    });

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: {
        settings: "unchanged",
        history: "skipped",
        collections: "skipped",
      },
    });
    expect(worker.putCalls).toBe(0);
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("reports synced when a settings cycle both adopts and publishes", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.seed("settings", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_language: {
          value: "vi",
          updatedAt: "2026-12-12T00:00:00.000Z",
        },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: { settings: "synced", history: "skipped", collections: "skipped" },
    });
    expect(localStorage.getItem("drplay_language")).toBe("vi");
    expect(requireEntry(requireSettingsDoc(worker), "drplay_theme").value).toBe(
      "dark",
    );
  });

  it("maps a too-large response to the error status", async () => {
    worker.forcedStatus = 413;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "error",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
  });

  it("publishes nothing over an unreadable remote on a push", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.seed("settings", { v: 2, updatedAt: "2026-12-12T00:00:00.000Z" });

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("unchanged");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("settings")).toMatchObject({ v: 2 });
  });
});
