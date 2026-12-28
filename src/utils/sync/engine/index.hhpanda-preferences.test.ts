// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../../types";
import { __setSyncWorkerUrlForTests } from "../syncClient";
import { runSyncCycle } from "./index";
import {
  HHPANDA_PREFERENCES_KEY,
  safeLocalStorageGet,
} from "../../storageKeys";
import {
  getHhpandaPreference,
  setHhpandaPreference,
} from "../../hhpandaPreferences";
import { setHhpandaGateEnabled } from "../../hhpandaGate";
import {
  __resetHhpandaPlaybackForTests,
  resolveHhpandaPlaybackSource,
} from "../../hhpandaPlayback";
import { writeSettingsSnapshot } from "../syncState";
import {
  WORKER,
  FakeWorker,
  SETTINGS_ONLY,
  options,
  requireEntry,
  requireSettingsDoc,
  clearDb,
} from "./engine.testUtils";

vi.mock("../../errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => false,
}));

const mockedInvoke = vi.mocked(invoke);
const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";
const TRACK: Track = {
  id: "hhpanda:show-a:tap-1",
  title: "Tập 1",
  artist: "Vietsub",
  streamUrl: "",
  source: "hhpanda",
  mimeType: "video/mp4",
  originalName: "Tập 1.mp4",
  hhpanda: {
    slug: "show-a",
    ep: "tap-1",
    sources: [
      { sv: 1, postId: "101", href: "https://hhpanda.st/a/tap-1-sv1.html" },
      { sv: 2, postId: "202", href: "https://hhpanda.st/a/tap-1-sv2.html" },
    ],
  },
};

let worker: FakeWorker;

beforeEach(async () => {
  localStorage.clear();
  await clearDb();
  vi.clearAllMocks();
  __resetHhpandaPlaybackForTests();
  setHhpandaGateEnabled(true);
  worker = new FakeWorker();
  vi.stubGlobal("fetch", worker.fetch);
  __setSyncWorkerUrlForTests(WORKER);
  mockedInvoke.mockImplementation((command: string, args?: unknown) => {
    if (command === "hhpanda_open_stream") {
      const payload = args as { sv: number };
      return Promise.resolve({
        url: STREAM_URL,
        engine: "vip4kv2",
        qtype: "vip4kv2",
        sv: payload.sv,
      });
    }
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  __setSyncWorkerUrlForTests("");
  vi.unstubAllGlobals();
});

describe("HHPanda preferences cloud sync (settings document)", () => {
  it("pushes a user preference change up to the settings document", async () => {
    // A brand-new value differs from the last-seen snapshot, which is exactly
    // what the settings poll uses to mark the settings part dirty.
    writeSettingsSnapshot({});
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pushed");
    const raw = requireEntry(
      requireSettingsDoc(worker),
      HHPANDA_PREFERENCES_KEY,
    ).value;
    expect(typeof raw).toBe("string");
    const parsed = JSON.parse(String(raw)) as {
      v: number;
      prefs: Record<string, { sv: number; quality: string }>;
    };
    expect(parsed.v).toBe(1);
    expect(parsed.prefs["show-a"]).toMatchObject({
      sv: 2,
      quality: "1080",
    });

    // The next local change is published as a newer edit (same key LWW).
    setHhpandaPreference("show-a", { sv: 1, quality: "4k" });
    const second = await runSyncCycle(options("both", SETTINGS_ONLY));
    expect(second.parts.settings).toBe("pushed");
    const updated = JSON.parse(
      String(
        requireEntry(requireSettingsDoc(worker), HHPANDA_PREFERENCES_KEY).value,
      ),
    ) as { prefs: Record<string, { sv: number; quality: string }> };
    expect(updated.prefs["show-a"]).toMatchObject({ sv: 1, quality: "4k" });
  });

  it("pulls a newer cloud preference into the local store and the next playback uses it", async () => {
    const remoteStamp = "2026-12-28T09:00:00.000Z";
    worker.seed("settings", {
      v: 1,
      updatedAt: remoteStamp,
      settings: {
        [HHPANDA_PREFERENCES_KEY]: {
          value: JSON.stringify({
            v: 1,
            prefs: {
              "show-a": { sv: 2, quality: "1080", updatedAt: remoteStamp },
              "bad slug": { sv: 1, quality: "4k" },
            },
          }),
          updatedAt: remoteStamp,
        },
      },
    });

    const outcome = await runSyncCycle(options("both", SETTINGS_ONLY));

    expect(outcome.parts.settings).toBe("pulled");
    expect(worker.putCalls).toBe(0);
    expect(getHhpandaPreference("show-a")).toEqual({
      sv: 2,
      quality: "1080",
      updatedAt: remoteStamp,
    });
    expect(getHhpandaPreference("bad slug")).toBeNull();
    const normalized = JSON.parse(
      safeLocalStorageGet(HHPANDA_PREFERENCES_KEY, "test-read", "test") ??
        "null",
    ) as { prefs: Record<string, unknown> };
    expect(Object.keys(normalized.prefs)).toEqual(["show-a"]);

    // No restart: the very next resolve reads the freshly synced preference.
    const source = await resolveHhpandaPlaybackSource(TRACK);

    expect(source).toMatchObject({ sv: 2, quality: "1080" });
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_open_stream", {
      postId: "202",
      ep: "tap-1",
      sv: 2,
      quality: "1080",
    });
  });
});
