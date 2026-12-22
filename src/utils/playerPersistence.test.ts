// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// In-memory kv backend so the tests exercise the module against a real
// get/set/del contract (mirrors db/kv.ts: undefined = missing key).
const kvStore = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../db/kv", () => ({
  get: vi.fn((key: string) => Promise.resolve(kvStore.get(key))),
  set: vi.fn((key: string, value: unknown) => {
    kvStore.set(key, value);
    return Promise.resolve();
  }),
  del: vi.fn((key: string) => {
    kvStore.delete(key);
    return Promise.resolve();
  }),
}));

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

import { captureError } from "./errorLog";
import {
  PLAYER_PERSISTENCE_KEYS,
  clearPlayerPersistence,
  readAudioSettings,
  readPlayMode,
  readQueue,
  readSession,
  writeAudioSettings,
  writePlayMode,
  writeQueue,
  writeSession,
} from "./playerPersistence";
import { ACTIVE_ACCOUNT_KEY, USER_EMAIL_KEY } from "./storageKeys";
import { useAuthStore } from "../store/authStore";
import type { Track } from "../types";

const SESSION_KEY = PLAYER_PERSISTENCE_KEYS.session;
const QUEUE_KEY = PLAYER_PERSISTENCE_KEYS.queue;
const PLAY_MODE_KEY = PLAYER_PERSISTENCE_KEYS.playMode;
const AUDIO_KEY = PLAYER_PERSISTENCE_KEYS.audio;

const ALICE = "alice@example.com";
const BOB = "bob@example.com";

function makeTrack(id: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: "Artist",
    streamUrl: `/stream/${id}`,
    queueItemId: `q-${id}`,
  };
}

const captureErrorMock = vi.mocked(captureError);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  kvStore.clear();
  useAuthStore.setState({ activeAccountId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("playerPersistence scoped round-trip (a)", () => {
  it("(a) có account → ghi/đọc qua key ::email với payload version 2", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    const session = { track: makeTrack("t1"), time: 12, duration: 240 };
    const queue = [makeTrack("t1"), makeTrack("t2")];

    writeSession(session);
    await writeQueue(queue);
    await writePlayMode("shuffle");

    // Write always lands on the scoped key with the additive v2 version field.
    expect(
      JSON.parse(localStorage.getItem(`${SESSION_KEY}::${ALICE}`) ?? "null"),
    ).toEqual({ v: 2, ...session });
    expect(kvStore.get(`${QUEUE_KEY}::${ALICE}`)).toEqual({
      v: 2,
      tracks: queue,
    });
    expect(kvStore.get(`${PLAY_MODE_KEY}::${ALICE}`)).toEqual({
      v: 2,
      mode: "shuffle",
    });
    expect(localStorage.getItem(SESSION_KEY)).toBeNull();
    expect(kvStore.has(QUEUE_KEY)).toBe(false);
    expect(kvStore.has(PLAY_MODE_KEY)).toBe(false);

    expect(await readSession()).toMatchObject(session);
    expect(await readQueue()).toEqual(queue);
    expect(await readPlayMode()).toBe("shuffle");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("(a2) chưa có account (sentinel default) → ghi vào key legacy global, không tạo ::default", async () => {
    const session = { track: makeTrack("t1"), time: 3, duration: 30 };

    writeSession(session);
    await writeQueue([makeTrack("t1")]);
    await writePlayMode("normal");

    expect(JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null")).toEqual({
      v: 2,
      ...session,
    });
    expect(kvStore.get(QUEUE_KEY)).toEqual({
      v: 2,
      tracks: [makeTrack("t1")],
    });
    expect(kvStore.get(PLAY_MODE_KEY)).toEqual({ v: 2, mode: "normal" });
    expect(localStorage.getItem(`${SESSION_KEY}::default`)).toBeNull();
  });
});

describe("playerPersistence active account id scope (Telegram)", () => {
  it("writes/reads ::telegram:<id> and never inherits a legacy unscoped payload", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        v: 2,
        track: makeTrack("legacy"),
        time: 1,
        duration: 2,
      }),
    );
    kvStore.set(QUEUE_KEY, { v: 2, tracks: [makeTrack("legacy")] });
    useAuthStore.setState({ activeAccountId: "telegram:42" });

    expect(await readSession()).toBeUndefined();
    expect(await readQueue()).toBeUndefined();

    const session = { track: makeTrack("tg1"), time: 4, duration: 30 };
    writeSession(session);
    await writeQueue([makeTrack("tg1")]);

    expect(
      JSON.parse(localStorage.getItem(`${SESSION_KEY}::telegram:42`) ?? "null"),
    ).toEqual({ v: 2, ...session });
    expect(kvStore.get(`${QUEUE_KEY}::telegram:42`)).toEqual({
      v: 2,
      tracks: [makeTrack("tg1")],
    });
    expect(localStorage.getItem(`${SESSION_KEY}::${ALICE}`)).toBeNull();
  });
});

describe("playerPersistence persisted active account before auth hydration", () => {
  it("reads the persisted active account's scope, not the stale Google email fallback", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale"),
        time: 1,
        duration: 10,
      }),
    );
    kvStore.set(`${QUEUE_KEY}::${ALICE}`, {
      v: 2,
      tracks: [makeTrack("google-stale")],
    });
    kvStore.set(`${PLAY_MODE_KEY}::${ALICE}`, { v: 2, mode: "shuffle" });
    localStorage.setItem(
      `${SESSION_KEY}::telegram:42`,
      JSON.stringify({
        v: 2,
        track: makeTrack("tg-latest"),
        time: 33,
        duration: 180,
      }),
    );
    kvStore.set(`${QUEUE_KEY}::telegram:42`, {
      v: 2,
      tracks: [makeTrack("tg-latest")],
    });
    kvStore.set(`${PLAY_MODE_KEY}::telegram:42`, { v: 2, mode: "repeat-all" });

    expect((await readSession())?.track?.id).toBe("tg-latest");
    expect((await readQueue())?.map((t) => t.id)).toEqual(["tg-latest"]);
    expect(await readPlayMode()).toBe("repeat-all");
  });

  it("a Telegram active account with no saved state never falls back to the stale Google/legacy session", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    localStorage.setItem(
      `${SESSION_KEY}::${ALICE}`,
      JSON.stringify({
        v: 2,
        track: makeTrack("google-stale"),
        time: 1,
        duration: 10,
      }),
    );
    kvStore.set(`${QUEUE_KEY}::${ALICE}`, {
      v: 2,
      tracks: [makeTrack("google-stale")],
    });
    kvStore.set(`${PLAY_MODE_KEY}::${ALICE}`, { v: 2, mode: "shuffle" });
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        track: makeTrack("legacy-stale"),
        time: 2,
        duration: 20,
      }),
    );

    expect(await readSession()).toBeUndefined();
    expect(await readQueue()).toBeUndefined();
    expect(await readPlayMode()).toBeUndefined();
  });
});

describe("playerPersistence legacy fallback (b)", () => {
  it("(b) chưa có account → đọc payload v1 cũ (session object, queue array, playmode string)", async () => {
    const track = makeTrack("t1");
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ track, time: 5, duration: 100 }),
    );
    kvStore.set(QUEUE_KEY, [track]);
    kvStore.set(PLAY_MODE_KEY, "repeat-all");

    expect(await readSession()).toMatchObject({
      track,
      time: 5,
      duration: 100,
    });
    expect(await readQueue()).toEqual([track]);
    expect(await readPlayMode()).toBe("repeat-all");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("(b2) account có scoped key trống → fallback một lần về legacy v1 (upgrade không mất dữ liệu)", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    const track = makeTrack("legacy-track");
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ track, time: 7, duration: 70 }),
    );
    kvStore.set(QUEUE_KEY, [track]);
    kvStore.set(PLAY_MODE_KEY, "shuffle");

    expect((await readSession())?.track?.id).toBe("legacy-track");
    expect(await readQueue()).toEqual([track]);
    expect(await readPlayMode()).toBe("shuffle");
  });

  it("(b3) scoped v2 có sẵn → thắng legacy cũ", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    const scopedTrack = makeTrack("scoped-track");
    localStorage.setItem(
      `${SESSION_KEY}::${ALICE}`,
      JSON.stringify({ v: 2, track: scopedTrack, time: 1, duration: 10 }),
    );
    kvStore.set(`${QUEUE_KEY}::${ALICE}`, {
      v: 2,
      tracks: [scopedTrack],
    });
    kvStore.set(`${PLAY_MODE_KEY}::${ALICE}`, { v: 2, mode: "repeat-one" });
    kvStore.set(QUEUE_KEY, [makeTrack("legacy-track")]);
    kvStore.set(PLAY_MODE_KEY, "normal");

    expect((await readSession())?.track?.id).toBe("scoped-track");
    expect((await readQueue())?.map((t) => t.id)).toEqual(["scoped-track"]);
    expect(await readPlayMode()).toBe("repeat-one");
  });
});

describe("playerPersistence clear (c)", () => {
  it("(c) clearPlayerPersistence xoá CẢ scoped + legacy (localStorage + kv)", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    writeSession({ track: makeTrack("t1"), time: 1, duration: 10 });
    await writeQueue([makeTrack("t1")]);
    await writePlayMode("shuffle");
    // Legacy residue from a pre-scope install.
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ track: makeTrack("old"), time: 1, duration: 10 }),
    );
    kvStore.set(QUEUE_KEY, [makeTrack("old")]);
    kvStore.set(PLAY_MODE_KEY, "normal");

    clearPlayerPersistence();

    expect(localStorage.getItem(`${SESSION_KEY}::${ALICE}`)).toBeNull();
    expect(localStorage.getItem(SESSION_KEY)).toBeNull();
    await vi.waitFor(() => {
      expect(kvStore.has(`${QUEUE_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(`${PLAY_MODE_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(`${SESSION_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(QUEUE_KEY)).toBe(false);
      expect(kvStore.has(PLAY_MODE_KEY)).toBe(false);
      expect(kvStore.has(SESSION_KEY)).toBe(false);
    });
  });

  it("(c2) email đã bị xoá trước khi clear (đúng thứ tự logout thật) → scoped key của account vừa dùng vẫn bị xoá", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    writeSession({ track: makeTrack("t1"), time: 1, duration: 10 });
    await writeQueue([makeTrack("t1")]);
    await writePlayMode("shuffle");

    // useAuth removes USER_EMAIL_KEY before the logout cleanup callback runs.
    localStorage.removeItem(USER_EMAIL_KEY);
    clearPlayerPersistence();

    expect(localStorage.getItem(`${SESSION_KEY}::${ALICE}`)).toBeNull();
    await vi.waitFor(() => {
      expect(kvStore.has(`${QUEUE_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(`${PLAY_MODE_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(`${SESSION_KEY}::${ALICE}`)).toBe(false);
    });
  });
});

describe("playerPersistence version + shape validation (d)", () => {
  it("(d1) session v1 (không version) đọc được; v:3 → log corrupt + fallback legacy", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    localStorage.setItem(
      `${SESSION_KEY}::${ALICE}`,
      JSON.stringify({
        v: 3,
        track: makeTrack("future"),
        time: 1,
        duration: 1,
      }),
    );
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ track: makeTrack("old"), time: 2, duration: 20 }),
    );

    const session = await readSession();

    expect(session?.track?.id).toBe("old");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-corrupt",
        ) as unknown as string,
      }),
    );
  });

  it("(d2) queue v2 đọc được; v:3 → log queue corrupt + fallback legacy; entry rác bị drop + log", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    kvStore.set(`${QUEUE_KEY}::${ALICE}`, {
      v: 3,
      tracks: [makeTrack("future")],
    });
    kvStore.set(QUEUE_KEY, [null, 42, makeTrack("valid")]);

    const queue = await readQueue();

    expect(queue?.map((t) => t.id)).toEqual(["valid"]);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-queue-corrupt",
        ) as unknown as string,
      }),
    );
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: "session-queue-dropped-invalid: 2",
      }),
    );
  });

  it("(d3) playmode v2 đọc được; rác → log session-playmode-corrupt + fallback legacy", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    kvStore.set(`${PLAY_MODE_KEY}::${ALICE}`, { v: 3, mode: "shuffle" });
    kvStore.set(PLAY_MODE_KEY, "normal");

    expect(await readPlayMode()).toBe("normal");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-playmode-corrupt",
        ) as unknown as string,
      }),
    );

    captureErrorMock.mockClear();
    kvStore.set(`${PLAY_MODE_KEY}::${ALICE}`, "rubbish");
    expect(await readPlayMode()).toBe("normal");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-playmode-corrupt",
        ) as unknown as string,
      }),
    );
  });

  it("(d4) JSON hỏng ở localStorage → log session-corrupt + fallback session trong kv", async () => {
    const track = makeTrack("kv-track");
    localStorage.setItem(`${SESSION_KEY}::${ALICE}`, "not-valid-json{{{");
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    kvStore.set(`${SESSION_KEY}::${ALICE}`, {
      v: 2,
      track,
      time: 9,
      duration: 90,
    });

    const session = await readSession();

    expect(session?.track?.id).toBe("kv-track");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "session-corrupt",
        ) as unknown as string,
      }),
    );
  });
});

describe("playerPersistence account isolation (e)", () => {
  it("(e) account B không thấy queue/playMode/session của A; A vẫn đọc được dữ liệu của A", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    writeSession({ track: makeTrack("a-track"), time: 1, duration: 10 });
    await writeQueue([makeTrack("a-track")]);
    await writePlayMode("shuffle");

    localStorage.setItem(USER_EMAIL_KEY, BOB);
    expect(await readSession()).toBeUndefined();
    expect(await readQueue()).toBeUndefined();
    expect(await readPlayMode()).toBeUndefined();

    writeSession({ track: makeTrack("b-track"), time: 2, duration: 20 });
    await writeQueue([makeTrack("b-track")]);
    await writePlayMode("normal");
    expect((await readSession())?.track?.id).toBe("b-track");
    expect((await readQueue())?.map((t) => t.id)).toEqual(["b-track"]);
    expect(await readPlayMode()).toBe("normal");

    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    expect((await readSession())?.track?.id).toBe("a-track");
    expect((await readQueue())?.map((t) => t.id)).toEqual(["a-track"]);
    expect(await readPlayMode()).toBe("shuffle");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });
});

describe("playerPersistence audio settings (volume/muted/audioDevice)", () => {
  it("round-trips account-scoped audio settings with the v2 envelope and clamps volume", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    const settings = {
      volume: 0.35,
      muted: true,
      audioDevice: "wasapi/{abc}",
    };
    await writeAudioSettings(settings);
    expect(kvStore.get(`${AUDIO_KEY}::${ALICE}`)).toEqual({
      v: 2,
      ...settings,
    });
    expect(await readAudioSettings()).toEqual(settings);
    expect(captureErrorMock).not.toHaveBeenCalled();

    await writeAudioSettings({
      volume: 7,
      muted: false,
      audioDevice: "auto",
    });
    await writeAudioSettings({
      volume: -3,
      muted: false,
      audioDevice: "auto",
    });
    expect(kvStore.get(`${AUDIO_KEY}::${ALICE}`)).toEqual({
      v: 2,
      volume: 0,
      muted: false,
      audioDevice: "auto",
    });
  });

  it("clamps an out-of-range persisted volume on read and falls back to auto for a blank device", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    kvStore.set(`${AUDIO_KEY}::${ALICE}`, {
      v: 2,
      volume: 2.5,
      muted: true,
      audioDevice: "   ",
    });
    expect(await readAudioSettings()).toEqual({
      volume: 1,
      muted: true,
      audioDevice: "auto",
    });
    kvStore.set(`${AUDIO_KEY}::${ALICE}`, {
      v: 2,
      volume: -2,
      muted: false,
      audioDevice: "auto",
    });
    expect(await readAudioSettings()).toEqual({
      volume: 0,
      muted: false,
      audioDevice: "auto",
    });
  });

  it("logs corrupt payloads (unsupported version / wrong shape) and falls back to the legacy key", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    kvStore.set(`${AUDIO_KEY}::${ALICE}`, {
      v: 3,
      volume: 0.5,
      muted: false,
      audioDevice: "auto",
    });
    kvStore.set(AUDIO_KEY, {
      v: 2,
      volume: 0.25,
      muted: false,
      audioDevice: "auto",
    });
    expect(await readAudioSettings()).toEqual({
      volume: 0.25,
      muted: false,
      audioDevice: "auto",
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "playerPersistence",
        message: expect.stringContaining(
          "audio-settings-corrupt",
        ) as unknown as string,
      }),
    );

    captureErrorMock.mockClear();
    kvStore.set(`${AUDIO_KEY}::${ALICE}`, {
      v: 2,
      volume: "loud",
      muted: false,
      audioDevice: "auto",
    });
    expect(await readAudioSettings()).toEqual({
      volume: 0.25,
      muted: false,
      audioDevice: "auto",
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "playerPersistence",
        message: expect.stringContaining(
          "audio-settings-corrupt",
        ) as unknown as string,
      }),
    );
  });

  it("logs a storage read failure and falls back to undefined instead of throwing", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    const { get } = await import("../db/kv");
    const getMock = vi.mocked(get);
    const original = getMock.getMockImplementation();
    getMock.mockRejectedValue(new Error("idb unavailable"));
    try {
      await expect(readAudioSettings()).resolves.toBeUndefined();
      expect(captureErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "playerPersistence",
          message: expect.stringContaining(
            "audio-settings-read-failed",
          ) as unknown as string,
        }),
      );
    } finally {
      if (original) getMock.mockImplementation(original);
      else getMock.mockReset();
    }
  });

  it("is isolated per account and wiped by clearPlayerPersistence", async () => {
    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    await writeAudioSettings({
      volume: 0.4,
      muted: false,
      audioDevice: "wasapi/{a}",
    });

    localStorage.setItem(USER_EMAIL_KEY, BOB);
    expect(await readAudioSettings()).toBeUndefined();
    await writeAudioSettings({
      volume: 0.8,
      muted: true,
      audioDevice: "auto",
    });
    expect(await readAudioSettings()).toEqual({
      volume: 0.8,
      muted: true,
      audioDevice: "auto",
    });

    localStorage.setItem(USER_EMAIL_KEY, ALICE);
    expect(await readAudioSettings()).toEqual({
      volume: 0.4,
      muted: false,
      audioDevice: "wasapi/{a}",
    });

    // Legacy residue from a pre-scope install is wiped too when clearing.
    kvStore.set(AUDIO_KEY, {
      v: 2,
      volume: 0.1,
      muted: false,
      audioDevice: "auto",
    });
    clearPlayerPersistence();
    await vi.waitFor(() => {
      expect(kvStore.has(`${AUDIO_KEY}::${ALICE}`)).toBe(false);
      expect(kvStore.has(AUDIO_KEY)).toBe(false);
    });
  });
});

describe("playerPersistence mixed-source tracks", () => {
  it("round-trips Drive/shared/Telegram tracks with source, resourceKey and durationSecs", async () => {
    const drive: Track = {
      ...makeTrack("same"),
      source: "google",
      resourceKey: "rk-1",
    };
    const shared: Track = {
      ...makeTrack("shared-1"),
      source: "shared",
      resourceKey: "rk-shared",
    };
    const tg: Track = {
      ...makeTrack("same"),
      queueItemId: "q-tg",
      source: "telegram",
      streamUrl: "",
      originalName: "tg.flac",
      durationSecs: 180,
    };
    await writeQueue([drive, shared, tg]);
    expect(await readQueue()).toEqual([drive, shared, tg]);
  });

  it("restores legacy tracks without source as-is (google behavior)", async () => {
    const legacy = makeTrack("old");
    await writeQueue([legacy]);
    const restored = await readQueue();
    expect(restored).toEqual([legacy]);
    expect(restored?.[0]?.source).toBeUndefined();
  });
});
