// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  applyHhpandaPreferencesValue,
  setHhpandaPreference,
} from "./hhpandaPreferences";
import {
  HHPANDA_CLOSE_STREAM_COMMAND,
  HHPANDA_OPEN_STREAM_COMMAND,
  HHPANDA_OPEN_STREAM_TIMEOUT_MS,
  HHPANDA_PROXY_START_COMMAND,
  HhpandaPlaybackError,
  __resetHhpandaPlaybackForTests,
  closeHhpandaStream,
  getCurrentHhpandaPlayback,
  hhpandaPlaybackMessageKey,
  releaseHhpandaPlayback,
  resolveHhpandaPlaybackSource,
  subscribeHhpandaPlayback,
  switchHhpandaSource,
} from "./hhpandaPlayback";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";

function makeHandle(overrides: Record<string, unknown> = {}) {
  return {
    url: STREAM_URL,
    engine: "pro",
    qtype: "pro",
    sv: 1,
    title: "Tập 1",
    ...overrides,
  };
}

function makeHhpandaTrack(
  sources: Array<{ sv: 1 | 2; postId: string; href: string }> = [
    { sv: 1, postId: "101", href: "https://hhpanda.st/watch/a/tap-1-sv1.html" },
    { sv: 2, postId: "202", href: "https://hhpanda.st/watch/a/tap-1-sv2.html" },
  ],
  overrides: Partial<Track> = {},
): Track {
  return {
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
      sources,
    },
    ...overrides,
  };
}

function invokeCalls(command: string): Array<Record<string, unknown>> {
  return (
    mockedInvoke.mock.calls as unknown as Array<
      [string, Record<string, unknown> | undefined]
    >
  )
    .filter((call) => call[0] === command)
    .map((call) => call[1] ?? {});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetHhpandaPlaybackForTests();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("hhpandaPlayback — resolveHhpandaPlaybackSource", () => {
  it("throws gate_disabled and invokes nothing while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack()),
    ).rejects.toMatchObject({ kind: "gate_disabled" });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(
      hhpandaPlaybackMessageKey(new HhpandaPlaybackError("gate_disabled")),
    ).toBe("hhpanda.playback.gate_disabled");
  });

  it("prefers sv1 at 4K with camelCase args by default", async () => {
    mockedInvoke.mockResolvedValue(makeHandle({ qtype: "vip4kv2" }));
    const listener = vi.fn();
    const unsubscribe = subscribeHhpandaPlayback(listener);

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
    ]);
    expect(source).toMatchObject({
      trackId: "hhpanda:show-a:tap-1",
      postId: "101",
      ep: "tap-1",
      sv: 1,
      quality: "4k",
      engine: "pro",
      qtype: "vip4kv2",
      url: STREAM_URL,
    });
    expect(getCurrentHhpandaPlayback()).toEqual(source);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("uses sv2 at 4K when sv1 is absent", async () => {
    mockedInvoke.mockResolvedValue(makeHandle({ sv: 2 }));
    const track = makeHhpandaTrack([
      {
        sv: 2,
        postId: "202",
        href: "https://hhpanda.st/watch/a/tap-1-sv2.html",
      },
    ]);

    const source = await resolveHhpandaPlaybackSource(track);

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "202", ep: "tap-1", sv: 2, quality: "4k" },
    ]);
    expect(source.sv).toBe(2);
  });

  it("falls back 4k → 1080 on quality_unavailable within the same source", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        const calls = invokeCalls(HHPANDA_OPEN_STREAM_COMMAND);
        const args = calls[calls.length - 1];
        if (args?.quality === "4k") {
          return Promise.reject(
            new Error("quality_unavailable [resolve]: no playable source"),
          );
        }
        return Promise.resolve(makeHandle({ qtype: "pro" }));
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source.quality).toBe("1080");
    expect(source.qtype).toBe("pro");
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
    ]);
  });

  it("falls back to sv2 after both qualities fail for sv1", async () => {
    mockedInvoke.mockImplementation((command: string, args) => {
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        const payload = args as { sv: number };
        if (payload.sv === 1) {
          return Promise.reject(
            new Error("quality_unavailable [resolve]: no playable source"),
          );
        }
        return Promise.resolve(makeHandle({ sv: 2, engine: "vip4kv2" }));
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source.sv).toBe(2);
    expect(source.engine).toBe("vip4kv2");
    expect(source.quality).toBe("4k");
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
      { postId: "202", ep: "tap-1", sv: 2, quality: "4k" },
    ]);
  });

  it("tries the full default chain sv1 4k → 1080, sv2 4k → 1080 before failing", async () => {
    mockedInvoke.mockRejectedValue(
      new Error("quality_unavailable [resolve]: no playable source"),
    );

    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack()),
    ).rejects.toMatchObject({ rustCode: "quality_unavailable" });

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
      { postId: "202", ep: "tap-1", sv: 2, quality: "4k" },
      { postId: "202", ep: "tap-1", sv: 2, quality: "1080" },
    ]);
  });

  it("fails explicitly without fallback when sv/quality are explicit", async () => {
    mockedInvoke.mockRejectedValue(
      new Error("quality_unavailable [resolve]: no playable source"),
    );

    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack(), {
        sv: 1,
        quality: "4k",
      }),
    ).rejects.toMatchObject({
      kind: "command",
      rustCode: "quality_unavailable",
    });

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
    ]);
    expect(getCurrentHhpandaPlayback()).toBeNull();
  });

  it("switchHhpandaSource re-opens with explicit source and closes the previous session", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        return Promise.resolve(
          getCurrentHhpandaPlayback() === null
            ? makeHandle()
            : makeHandle({
                url: "http://127.0.0.1:45678/stream/cap-1/hh/sid-2/entry.m3u8",
                sv: 2,
                engine: "tiktik",
              }),
        );
      }
      return Promise.resolve(undefined);
    });
    const track = makeHhpandaTrack();
    await resolveHhpandaPlaybackSource(track);

    const next = await switchHhpandaSource(track, { sv: 2, quality: "auto" });

    expect(next.sv).toBe(2);
    expect(next.quality).toBe("auto");
    const openCalls = invokeCalls(HHPANDA_OPEN_STREAM_COMMAND);
    expect(openCalls[openCalls.length - 1]).toEqual({
      postId: "202",
      ep: "tap-1",
      sv: 2,
      quality: "auto",
    });
    expect(invokeCalls(HHPANDA_CLOSE_STREAM_COMMAND)).toEqual([
      { url: STREAM_URL },
    ]);
    expect(getCurrentHhpandaPlayback()?.url).toContain("sid-2");
  });

  it("reports the last error and logs only the code when every candidate fails", async () => {
    mockedInvoke.mockRejectedValue(
      new Error(
        "quality_unavailable [resolve]: upstream https://secret.example",
      ),
    );

    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack()),
    ).rejects.toMatchObject({ rustCode: "quality_unavailable" });

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toHaveLength(4);
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).not.toContain("secret.example");
    expect(logged).toContain("quality_unavailable");
  });

  it("starts the stream proxy once and retries when the proxy is not started", async () => {
    let proxyStarted = false;
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_PROXY_START_COMMAND) {
        proxyStarted = true;
        return Promise.resolve({ port: 45678, capability: "cap-1" });
      }
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        if (!proxyStarted) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        return Promise.resolve(makeHandle());
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source.url).toBe(STREAM_URL);
    expect(invokeCalls(HHPANDA_PROXY_START_COMMAND)).toEqual([{}]);
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
    ]);
  });

  it("fails with proxy_start when the proxy still refuses to start", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === HHPANDA_PROXY_START_COMMAND) {
        return Promise.reject(new Error("bind failed"));
      }
      return Promise.reject(new Error("stream proxy is not started"));
    });

    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack()),
    ).rejects.toMatchObject({ kind: "proxy_start" });
    expect(
      hhpandaPlaybackMessageKey(new HhpandaPlaybackError("proxy_start")),
    ).toBe("hhpanda.playback.proxy_failed");
  });

  it("rejects malformed handles and missing metadata without crashing", async () => {
    mockedInvoke.mockResolvedValue({ url: "http://evil.example/x" });
    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack()),
    ).rejects.toMatchObject({ kind: "parse" });

    mockedInvoke.mockClear();
    const missing = makeHhpandaTrack();
    delete missing.hhpanda;
    await expect(resolveHhpandaPlaybackSource(missing)).rejects.toMatchObject({
      kind: "no_metadata",
    });
    await expect(
      resolveHhpandaPlaybackSource(makeHhpandaTrack([])),
    ).rejects.toMatchObject({ kind: "no_metadata" });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("rejects when an explicit sv is not present on the track", async () => {
    const onlySv1 = makeHhpandaTrack([
      {
        sv: 1,
        postId: "101",
        href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
      },
    ]);
    await expect(
      resolveHhpandaPlaybackSource(onlySv1, { sv: 2, quality: "1080" }),
    ).rejects.toMatchObject({ kind: "no_metadata" });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("times out a hung open_stream command and maps it to a network error message", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));

    const pending = resolveHhpandaPlaybackSource(makeHhpandaTrack());
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(HHPANDA_OPEN_STREAM_TIMEOUT_MS * 5);
    await assertion;
  });

  it("applies the stored preference for the show before the default chain", async () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
    mockedInvoke.mockResolvedValue(makeHandle({ sv: 2, qtype: "pro" }));

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "202", ep: "tap-1", sv: 2, quality: "1080" },
    ]);
    expect(source).toMatchObject({ sv: 2, quality: "1080" });
  });

  it("keeps the default 4K + Vietsub chain for a different show without a preference", async () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
    mockedInvoke.mockResolvedValue(makeHandle());
    const otherShow = makeHhpandaTrack(
      [
        {
          sv: 1,
          postId: "101",
          href: "https://hhpanda.st/watch/b/tap-1-sv1.html",
        },
        {
          sv: 2,
          postId: "202",
          href: "https://hhpanda.st/watch/b/tap-1-sv2.html",
        },
      ],
      {
        id: "hhpanda:show-b:tap-1",
        hhpanda: {
          slug: "show-b",
          ep: "tap-1",
          sources: [
            {
              sv: 1,
              postId: "101",
              href: "https://hhpanda.st/watch/b/tap-1-sv1.html",
            },
            {
              sv: 2,
              postId: "202",
              href: "https://hhpanda.st/watch/b/tap-1-sv2.html",
            },
          ],
        },
      },
    );

    await resolveHhpandaPlaybackSource(otherShow);

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
    ]);
  });

  it("falls back from a stored 4K preference to 1080 on the same source", async () => {
    setHhpandaPreference("show-a", { sv: 1, quality: "4k" });
    mockedInvoke.mockImplementation((command: string, args) => {
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        const payload = args as { quality: string };
        if (payload.quality === "4k") {
          return Promise.reject(
            new Error("quality_unavailable [resolve]: no playable source"),
          );
        }
        return Promise.resolve(makeHandle({ qtype: "pro" }));
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source).toMatchObject({ sv: 1, quality: "1080" });
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
    ]);
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("hhpanda-preference-fallback");
  });

  it("falls back to another source when the preferred source fails, keeping the chosen quality first", async () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
    mockedInvoke.mockImplementation((command: string, args) => {
      if (command === HHPANDA_OPEN_STREAM_COMMAND) {
        const payload = args as { sv: number; quality: string };
        if (payload.sv === 2) {
          return Promise.reject(
            new Error("quality_unavailable [resolve]: no playable source"),
          );
        }
        return Promise.resolve(makeHandle({ sv: 1, qtype: "pro" }));
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source).toMatchObject({ sv: 1, quality: "1080" });
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "202", ep: "tap-1", sv: 2, quality: "1080" },
      { postId: "202", ep: "tap-1", sv: 2, quality: "4k" },
      { postId: "101", ep: "tap-1", sv: 1, quality: "1080" },
    ]);
  });

  it("ignores the stored preference when sv/quality are pinned explicitly", async () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
    mockedInvoke.mockResolvedValue(makeHandle());

    await resolveHhpandaPlaybackSource(makeHhpandaTrack(), {
      sv: 1,
      quality: "4k",
    });

    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)).toEqual([
      { postId: "101", ep: "tap-1", sv: 1, quality: "4k" },
    ]);
  });

  it("uses a preference delivered through the sync apply path on the next resolve", async () => {
    const applied = applyHhpandaPreferencesValue(
      JSON.stringify({
        v: 1,
        prefs: {
          "show-a": {
            sv: 2,
            quality: "1080",
            updatedAt: "2026-12-28T09:00:00.000Z",
          },
        },
      }),
    );
    expect(applied).toBe(true);
    mockedInvoke.mockResolvedValue(makeHandle({ sv: 2, qtype: "pro" }));

    const source = await resolveHhpandaPlaybackSource(makeHhpandaTrack());

    expect(source).toMatchObject({ sv: 2, quality: "1080" });
    expect(invokeCalls(HHPANDA_OPEN_STREAM_COMMAND)[0]).toEqual({
      postId: "202",
      ep: "tap-1",
      sv: 2,
      quality: "1080",
    });
  });
});

describe("hhpandaPlayback — close/release", () => {
  it("closes a stream best-effort and swallows/logs failures", async () => {
    mockedInvoke.mockRejectedValue(new Error("close exploded"));
    await expect(closeHhpandaStream(STREAM_URL)).resolves.toBeUndefined();
    expect(invokeCalls(HHPANDA_CLOSE_STREAM_COMMAND)).toEqual([
      { url: STREAM_URL },
    ]);
    expect(mockedCaptureError).toHaveBeenCalled();
  });

  it("releaseHhpandaPlayback closes only the matching track and clears state", async () => {
    mockedInvoke.mockResolvedValue(makeHandle());
    await resolveHhpandaPlaybackSource(makeHhpandaTrack());
    mockedInvoke.mockClear();

    releaseHhpandaPlayback("other-track");
    expect(invokeCalls(HHPANDA_CLOSE_STREAM_COMMAND)).toEqual([]);
    expect(getCurrentHhpandaPlayback()).not.toBeNull();

    releaseHhpandaPlayback("hhpanda:show-a:tap-1");
    expect(invokeCalls(HHPANDA_CLOSE_STREAM_COMMAND)).toEqual([
      { url: STREAM_URL },
    ]);
    expect(getCurrentHhpandaPlayback()).toBeNull();
  });

  it("maps error kinds to i18n keys", () => {
    expect(hhpandaPlaybackMessageKey({ kind: "no_metadata" })).toBe(
      "hhpanda.playback.unavailable",
    );
    expect(
      hhpandaPlaybackMessageKey(
        new HhpandaPlaybackError("command", "quality_unavailable [resolve]: x"),
      ),
    ).toBe("hhpanda.playback.quality_unavailable");
    expect(
      hhpandaPlaybackMessageKey(
        new HhpandaPlaybackError("command", "network_error [fetch]: x"),
      ),
    ).toBe("hhpanda.playback.network_error");
    expect(hhpandaPlaybackMessageKey(new HhpandaPlaybackError("timeout"))).toBe(
      "hhpanda.playback.network_error",
    );
    expect(
      hhpandaPlaybackMessageKey(
        new HhpandaPlaybackError("command", "player_failed [player]: x"),
      ),
    ).toBe("hhpanda.playback.playback_failed");
  });
});
