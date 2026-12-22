// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../db/db";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import { toSyncedTrack } from "../syncDocs";
import {
  EPOCH_ISO,
  markDirty,
  readDirtyFlags,
  readSettingsMeta,
  readSettingsSnapshot,
  readSyncStatus,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "../syncState";
import {
  WORKER,
  TOKEN,
  EMAIL,
  FakeWorker,
  SETTINGS_ONLY,
  HISTORY_ONLY,
  options,
  TRACK,
  TRACK2,
  requireSettingsDoc,
  requireWatchDoc,
  requireEntry,
  clearDb,
} from "./engine.testUtils";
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

describe("not configured", () => {
  it("reports not-configured for the whole cycle without a single request", async () => {
    __setSyncWorkerUrlForTests("");

    const outcome = await runSyncCycle(options());

    expect(outcome).toEqual({
      status: "not-configured",
      parts: {
        settings: "skipped",
        history: "skipped",
        collections: "skipped",
      },
    });
    expect(worker.getCalls).toBe(0);
    expect(worker.putCalls).toBe(0);
    expect(worker.urls).toHaveLength(0);
  });
});

describe("settings", () => {
  it("lets the cloud win on a first sync (no local stamp ⇒ EPOCH)", async () => {
    localStorage.setItem("drplay_theme", "light");
    const remoteStamp = "2026-12-12T00:00:00.000Z";
    worker.seed("settings", {
      v: 1,
      updatedAt: remoteStamp,
      settings: { drplay_theme: { value: "dark", updatedAt: remoteStamp } },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "ok",
      parts: { settings: "pulled", history: "skipped", collections: "skipped" },
    });
    expect(localStorage.getItem("drplay_theme")).toBe("dark");
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("dark");
    expect(readSettingsMeta()["drplay_theme"]).toBe(remoteStamp);
    // A value that came FROM the cloud must not be echoed straight back.
    expect(worker.putCalls).toBe(0);
    // The access token never travels in a URL.
    expect(worker.urls.every((url) => !url.includes(TOKEN))).toBe(true);
    // The engine reports the status; persisting it is the caller's job.
    expect(readSyncStatus()).toEqual({ at: null, result: null });
  });

  it("stamps a locally changed setting with now and publishes it", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    writeSettingsMeta({ drplay_theme: "2026-01-01T00:00:00.000Z" });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    expect(outcome.status).toBe("ok");
    expect(worker.putCalls).toBe(1);

    const entry = requireEntry(requireSettingsDoc(worker), "drplay_theme");
    expect(entry.value).toBe("dark");
    // The old stamp would lose the merge against a concurrent edit elsewhere.
    expect(entry.updatedAt).not.toBe(EPOCH_ISO);
    expect(entry.updatedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(Number.isFinite(Date.parse(entry.updatedAt))).toBe(true);

    // Snapshot/stamps now describe what the cloud holds, so the next cycle is a
    // no-op (this is the "no setter hook" bookkeeping).
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("dark");
    expect(readSettingsMeta()["drplay_theme"]).toBe(entry.updatedAt);
    expect(readDirtyFlags().settings).toBe(false);
  });

  it("does not write when neither side changed", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    writeSettingsMeta({ drplay_theme: "2026-01-01T00:00:00.000Z" });

    await runSyncCycle(options());
    const putsAfterFirstCycle = worker.putCalls;
    const getsAfterFirstCycle = worker.getCalls;

    const second = await runSyncCycle(options());

    expect(worker.putCalls).toBe(putsAfterFirstCycle);
    // The second cycle only revalidates: the ETag cache turns every read into a
    // 304 with no body to parse.
    expect(worker.getCalls).toBe(getsAfterFirstCycle + 3);
    expect(second.parts).toEqual({
      settings: "unchanged",
      history: "unchanged",
      collections: "unchanged",
    });
  });

  it("does not apply a remote value when the direction is push-only", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    // A pending edit is what makes a push-only cycle write at all.
    markDirty("settings");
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

    const outcome = await runSyncCycle(options("push", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    // The cloud value was MERGED (so the write cannot destroy it) but never
    // written into this machine's settings.
    expect(localStorage.getItem("drplay_language")).toBeNull();
    expect(localStorage.getItem("drplay_theme")).toBe("dark");

    const published = requireSettingsDoc(worker);
    expect(requireEntry(published, "drplay_theme").value).toBe("dark");
    expect(requireEntry(published, "drplay_language").value).toBe("vi");
    expect(readDirtyFlags().settings).toBe(false);
  });

  it("never PUTs in pull-only mode", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "dark" });
    markDirty("settings");
    worker.seed("settings", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_theme: { value: "light", updatedAt: "2026-12-12T00:00:00.000Z" },
      },
    });

    const outcome = await runSyncCycle(options("pull", SETTINGS_ONLY));

    expect(worker.putCalls).toBe(0);
    expect(localStorage.getItem("drplay_theme")).toBe("light");
    expect(outcome.parts.settings).toBe("pulled");
    // A pending push is not lost by a pull-only cycle.
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("retries the CAS once after a 412", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.forcedPutStatuses.push(412);

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.status).toBe("ok");
    expect(worker.putCalls).toBe(2);
    expect(requireEntry(requireSettingsDoc(worker), "drplay_theme").value).toBe(
      "dark",
    );
  });

  it("reports unauthorized without touching the dirty flag", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.forcedStatus = 401;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome).toEqual({
      status: "unauthorized",
      parts: { settings: "failed", history: "skipped", collections: "skipped" },
    });
    expect(worker.putCalls).toBe(0);
    expect(readDirtyFlags().settings).toBe(true);
  });

  it("reports offline on a transport error and keeps the dirty flag", async () => {
    localStorage.setItem("drplay_theme", "dark");
    writeSettingsSnapshot({ drplay_theme: "light" });
    markDirty("settings");
    worker.failTransport = true;

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.status).toBe("offline");
    expect(outcome.parts.settings).toBe("failed");
    // The edit is still pending: the next cycle must try again.
    expect(readDirtyFlags().settings).toBe(true);
    expect(localStorage.getItem("drplay_theme")).toBe("dark");
  });

  it("leaves local settings alone when the remote document has an unknown shape", async () => {
    localStorage.setItem("drplay_theme", "light");
    writeSettingsSnapshot({ drplay_theme: "light" });
    worker.seed("settings", {
      v: 2,
      updatedAt: "2026-12-12T00:00:00.000Z",
      settings: {
        drplay_theme: { value: "dark", updatedAt: "2026-12-12T00:00:00.000Z" },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("failed");
    expect(outcome.status).toBe("error");
    // Nothing was applied, nothing was published over the newer document.
    expect(localStorage.getItem("drplay_theme")).toBe("light");
    expect(readSettingsSnapshot()["drplay_theme"]).toBe("light");
    expect(worker.putCalls).toBe(0);
    expect(worker.doc("settings")).toMatchObject({ v: 2 });
  });
});

describe("category switches", () => {
  it("skips a disabled category without reading or writing it", async () => {
    const outcome = await runSyncCycle(
      options("both", { settings: true, history: false, collections: true }),
    );

    expect(outcome.parts.history).toBe("skipped");
    expect(worker.urlsMatching("/v1/history?part=watch")).toHaveLength(0);
    // The other two categories still ran.
    expect(worker.urlsMatching("/v1/settings").length).toBeGreaterThan(0);
    expect(
      worker.urlsMatching("/v1/history?part=collections").length,
    ).toBeGreaterThan(0);
  });
});

describe("watch history", () => {
  const DRIVE_TRACK = {
    id: "d1",
    title: "Drive Song",
    artist: "",
    streamUrl: "",
    source: "google" as const,
  };

  it("keeps Drive history rows with empty streamUrl and never warns on repeated syncs", async () => {
    const synced = toSyncedTrack(DRIVE_TRACK);
    await db.recentTracks.put({
      id: "d1",
      userEmail: EMAIL,
      track: DRIVE_TRACK,
      createdAt: 100,
      watchUpdatedAt: 200,
    });
    await db.playCounts.put({
      id: "d1",
      userEmail: EMAIL,
      track: DRIVE_TRACK,
      count: 7,
    });
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [
        {
          id: "d1",
          watchUpdatedAt: 200,
          createdAt: 100,
          track: synced,
        },
      ],
      playCounts: [{ id: "d1", count: 7, track: synced }],
      folderVisits: [],
    });

    const first = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(first.parts.history).toBe("unchanged");
    expect(captureErrorMock).not.toHaveBeenCalled();
    const remote = requireWatchDoc(worker);
    expect(remote.recentTracks).toHaveLength(1);
    expect(remote.playCounts).toHaveLength(1);
    expect(await db.recentTracks.get([EMAIL, "d1"])).toBeDefined();
    expect((await db.playCounts.get([EMAIL, "d1"]))?.count).toBe(7);

    const second = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(second.parts.history).toBe("unchanged");
    expect(captureErrorMock).not.toHaveBeenCalled();
    expect(worker.putCalls).toBe(0);
  });

  it("adopts a remote Drive history row with empty streamUrl instead of dropping it", async () => {
    const synced = toSyncedTrack(DRIVE_TRACK);
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [
        {
          id: "d1",
          watchUpdatedAt: 200,
          createdAt: 100,
          track: synced,
        },
      ],
      playCounts: [{ id: "d1", count: 7, track: synced }],
      folderVisits: [],
    });

    const outcome = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(outcome.parts.history).toBe("pulled");
    expect(captureErrorMock).not.toHaveBeenCalled();
    const recent = await db.recentTracks.get([EMAIL, "d1"]);
    expect(recent?.track).toMatchObject({
      id: "d1",
      streamUrl: "",
      source: "google",
    });
    expect((await db.playCounts.get([EMAIL, "d1"]))?.count).toBe(7);
    const remote = requireWatchDoc(worker);
    expect(remote.recentTracks).toHaveLength(1);
    expect(remote.playCounts).toHaveLength(1);
  });

  it("pushes a newer local row and adopts a newer remote one", async () => {
    await db.recentTracks.put({
      id: "t1",
      userEmail: EMAIL,
      track: TRACK,
      createdAt: 1000,
      watchUpdatedAt: 2000,
      watchPosition: 42,
    });
    await db.recentTracks.put({
      id: "t2",
      userEmail: EMAIL,
      track: TRACK2,
      createdAt: 500,
      watchUpdatedAt: 5000,
      watchPosition: 3,
    });
    worker.seed("history-watch", {
      v: 1,
      updatedAt: "2026-12-12T00:00:00.000Z",
      recentTracks: [
        {
          id: "t1",
          watchUpdatedAt: 1000,
          createdAt: 1000,
          watchPosition: 5,
          track: toSyncedTrack(TRACK),
        },
        {
          id: "t2",
          watchUpdatedAt: 9000,
          createdAt: 500,
          watchPosition: 77,
          track: toSyncedTrack(TRACK2),
        },
      ],
      playCounts: [],
      folderVisits: [],
    });

    const outcome = await runSyncCycle(options("both", HISTORY_ONLY));

    expect(outcome.parts.history).toBe("synced");
    const remote = requireWatchDoc(worker);
    const remoteT1 = remote.recentTracks.find((row) => row.id === "t1");
    const remoteT2 = remote.recentTracks.find((row) => row.id === "t2");
    // Local row was newer (2000 > 1000) ⇒ its position reached the cloud.
    expect(remoteT1?.watchPosition).toBe(42);
    // Remote row was newer (9000 > 5000) ⇒ the cloud keeps it.
    expect(remoteT2?.watchPosition).toBe(77);

    // …and the newer remote row was written into the local table.
    const localT2 = await db.recentTracks.get([EMAIL, "t2"]);
    expect(localT2?.watchPosition).toBe(77);
    expect(localT2?.watchUpdatedAt).toBe(9000);
    // The local-newer row was not rewritten locally.
    const localT1 = await db.recentTracks.get([EMAIL, "t1"]);
    expect(localT1?.watchPosition).toBe(42);
  });
});
