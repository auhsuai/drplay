// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  STP_CLOSE_STREAM_COMMAND,
  STP_OPEN_STREAM_COMMAND,
  STP_OPEN_STREAM_TIMEOUT_MS,
  STP_PROXY_START_COMMAND,
  StpPlaybackError,
  __resetStpPlaybackForTests,
  closeStpStream,
  getCurrentStpPlayback,
  releaseStpPlayback,
  resolveStpPlaybackSource,
  stpPlaybackMessageKey,
  subscribeStpPlayback,
  switchStpSource,
} from "./sieutamphimPlayback";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/v2/sid-a/video.mp4";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/v2/sid-b/video.mp4";

function makeHandle(overrides: Record<string, unknown> = {}) {
  return {
    url: STREAM_A,
    engine: "hx",
    server: "hx",
    quality: "1080p",
    title: "Tập 1",
    ...overrides,
  };
}

function makeStpTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
    title: "Tập 1",
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    mimeType: "video/mp4",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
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
  __resetStpPlaybackForTests();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sieutamphimPlayback — resolveStpPlaybackSource", () => {
  it("throws gate_disabled and invokes nothing while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({ kind: "gate_disabled" });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(stpPlaybackMessageKey(new StpPlaybackError("gate_disabled"))).toBe(
      "stp.playback.gate_disabled",
    );
  });

  it("opens with null server/quality/best overrides by default and stores the live session", async () => {
    mockedInvoke.mockResolvedValue(makeHandle());
    const listener = vi.fn();
    const unsubscribe = subscribeStpPlayback(listener);

    const source = await resolveStpPlaybackSource(makeStpTrack());

    expect(invokeCalls(STP_OPEN_STREAM_COMMAND)).toEqual([
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: null,
        quality: null,
      },
    ]);
    expect(source).toEqual({
      trackId: "stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1",
      slug: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "tap-1",
      quality: "1080",
      engine: "hx",
      server: "hx",
      title: "Tập 1",
      url: STREAM_A,
    });
    expect(getCurrentStpPlayback()).toEqual(source);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("passes explicit quality/server and reports the effective resolved quality", async () => {
    mockedInvoke.mockResolvedValue(
      makeHandle({ quality: "720p", server: "hx", engine: "hx" }),
    );

    const source = await resolveStpPlaybackSource(makeStpTrack(), {
      quality: "720",
      server: "hx",
    });

    expect(invokeCalls(STP_OPEN_STREAM_COMMAND)).toEqual([
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: "hx",
        quality: "720",
      },
    ]);
    expect(source.quality).toBe("720");
  });

  it("reports kp sessions as 1080p and keeps the kp engine/server", async () => {
    mockedInvoke.mockResolvedValue({
      url: "http://127.0.0.1:45678/stream/cap-1/v2/sid-kp/entry.m3u8",
      engine: "kp",
      server: "kp",
      title: "Tập 1",
    });

    const source = await resolveStpPlaybackSource(makeStpTrack(), {
      server: "kp",
      quality: "360",
    });

    expect(source).toMatchObject({
      engine: "kp",
      server: "kp",
      quality: "1080",
      url: "http://127.0.0.1:45678/stream/cap-1/v2/sid-kp/entry.m3u8",
    });
  });

  it("maps best/empty-like explicit quality to null (Rust chooses the highest)", async () => {
    mockedInvoke.mockResolvedValue(makeHandle({ quality: "720p" }));
    const source = await resolveStpPlaybackSource(makeStpTrack(), {
      quality: "best",
    });
    expect(invokeCalls(STP_OPEN_STREAM_COMMAND)).toEqual([
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: null,
        quality: null,
      },
    ]);
    expect(source.quality).toBe("720");
  });

  it("rejects missing metadata without invoking or crashing", async () => {
    const missing = makeStpTrack();
    delete missing.stp;
    await expect(resolveStpPlaybackSource(missing)).rejects.toMatchObject({
      kind: "no_metadata",
    });

    const emptySlug = makeStpTrack();
    emptySlug.stp = {
      slug: "  ",
      ep: "tap-1",
      servers: [],
      hasHx: false,
      hasKp: false,
    };
    await expect(resolveStpPlaybackSource(emptySlug)).rejects.toMatchObject({
      kind: "no_metadata",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(stpPlaybackMessageKey(new StpPlaybackError("no_metadata"))).toBe(
      "stp.playback.unavailable",
    );
  });

  it("rejects malformed handles (non-local or missing /v2/ route or bad engine)", async () => {
    mockedInvoke.mockResolvedValue(
      makeHandle({ url: "http://evil.example/x" }),
    );
    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({ kind: "parse" });

    mockedInvoke.mockResolvedValue(
      makeHandle({
        url: "http://127.0.0.1:45678/stream/cap-1/v1/sid/entry.m3u8",
      }),
    );
    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({ kind: "parse" });

    mockedInvoke.mockResolvedValue(makeHandle({ engine: "pro" }));
    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({ kind: "parse" });
    expect(getCurrentStpPlayback()).toBeNull();
  });

  it("starts the stream proxy once and retries exactly once when it was not started", async () => {
    let proxyStarted = false;
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_PROXY_START_COMMAND) {
        proxyStarted = true;
        return Promise.resolve({ port: 45678, capability: "cap-1" });
      }
      if (command === STP_OPEN_STREAM_COMMAND) {
        if (!proxyStarted) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        return Promise.resolve(makeHandle());
      }
      return Promise.resolve(undefined);
    });

    const source = await resolveStpPlaybackSource(makeStpTrack());

    expect(source.url).toBe(STREAM_A);
    expect(invokeCalls(STP_PROXY_START_COMMAND)).toEqual([{}]);
    expect(invokeCalls(STP_OPEN_STREAM_COMMAND)).toEqual([
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: null,
        quality: null,
      },
      {
        showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
        ep: "tap-1",
        server: null,
        quality: null,
      },
    ]);
  });

  it("deduplicates concurrent stream_proxy_start calls", async () => {
    let openCalls = 0;
    let proxyCalls = 0;
    const startResolvers: Array<(value: unknown) => void> = [];
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_PROXY_START_COMMAND) {
        proxyCalls += 1;
        return new Promise((resolve) => {
          startResolvers.push(resolve);
        });
      }
      if (command === STP_OPEN_STREAM_COMMAND) {
        openCalls += 1;
        if (proxyCalls === 0) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        // The first two open calls reject before the proxy starts; later ones
        // resolve after the shared start promise completes.
        const callIndex = openCalls;
        if (callIndex <= 2) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        return Promise.resolve(makeHandle());
      }
      return Promise.resolve(undefined);
    });

    const first = resolveStpPlaybackSource(makeStpTrack());
    const second = resolveStpPlaybackSource(makeStpTrack());
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(proxyCalls).toBe(1);
    startResolvers[0]?.({ port: 45678, capability: "cap-1" });
    await Promise.all([first, second]);
    expect(proxyCalls).toBe(1);
    expect(openCalls).toBe(4);
  });

  it("fails with proxy_start when the proxy still refuses to start", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_PROXY_START_COMMAND) {
        return Promise.reject(new Error("bind failed"));
      }
      return Promise.reject(new Error("stream proxy is not started"));
    });

    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({ kind: "proxy_start" });
    expect(stpPlaybackMessageKey(new StpPlaybackError("proxy_start"))).toBe(
      "stp.playback.proxy_failed",
    );
  });

  it("retries once after proxy start and keeps the Rust error code when the retry fails", async () => {
    mockedInvoke.mockImplementation((command: string, args) => {
      if (command === STP_PROXY_START_COMMAND) {
        return Promise.resolve({ port: 45678, capability: "cap-1" });
      }
      if (command === STP_OPEN_STREAM_COMMAND) {
        const calls = invokeCalls(STP_OPEN_STREAM_COMMAND);
        if (calls.length === 1) {
          return Promise.reject(new Error("stream proxy is not started"));
        }
        void args;
        return Promise.reject(
          new Error(
            "quality_unavailable [hx]: upstream https://secret.example/token",
          ),
        );
      }
      return Promise.resolve(undefined);
    });

    await expect(
      resolveStpPlaybackSource(makeStpTrack()),
    ).rejects.toMatchObject({
      kind: "command",
      rustCode: "quality_unavailable",
    });
    expect(invokeCalls(STP_PROXY_START_COMMAND)).toHaveLength(1);
    expect(invokeCalls(STP_OPEN_STREAM_COMMAND)).toHaveLength(2);
    expect(getCurrentStpPlayback()).toBeNull();
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("quality_unavailable");
    expect(logged).not.toContain("secret.example");
  });

  it("times out a hung open_stream command and maps it to a network error", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));

    const pending = resolveStpPlaybackSource(makeStpTrack());
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(STP_OPEN_STREAM_TIMEOUT_MS + 1);
    await assertion;
    expect(stpPlaybackMessageKey(new StpPlaybackError("timeout"))).toBe(
      "stp.playback.network_error",
    );
  });

  it("rejects an already-aborted signal before invoking anything", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveStpPlaybackSource(makeStpTrack(), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("closes the newly opened session when aborted while open_stream is in flight", async () => {
    const controller = new AbortController();
    const openResolvers: Array<(value: unknown) => void> = [];
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_OPEN_STREAM_COMMAND) {
        return new Promise((resolve) => {
          openResolvers.push(resolve);
        });
      }
      return Promise.resolve(undefined);
    });

    const pending = resolveStpPlaybackSource(makeStpTrack(), {
      signal: controller.signal,
    });
    controller.abort();
    openResolvers[0]?.(makeHandle());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(getCurrentStpPlayback()).toBeNull();
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
  });

  it("maps every Rust error code to its i18n key (logging only the code)", async () => {
    const cases: Array<[string, string]> = [
      ["quality_unavailable [hx]: x", "stp.playback.quality_unavailable"],
      ["server_unavailable [resolve]: x", "stp.playback.server_unavailable"],
      ["base_url_unavailable [base]: x", "stp.playback.base_url_unavailable"],
      ["resolve_failed [embed]: x", "stp.playback.resolve_failed"],
      ["network_error [fetch]: x", "stp.playback.network_error"],
      ["decrypt_failed [abyss]: x", "stp.playback.playback_failed"],
      ["parse_failed [episode]: x", "stp.playback.playback_failed"],
      ["internal_error [internal]: x", "stp.playback.playback_failed"],
      ["invalid_input [quality]: x", "stp.playback.playback_failed"],
      ["invalid_id_format [show_id]: x", "stp.playback.unavailable"],
      ["unknown_show_id [show_id]: x", "stp.playback.unavailable"],
      ["registry_unavailable [registry]: x", "stp.playback.unavailable"],
    ];
    for (const [message, key] of cases) {
      __resetStpPlaybackForTests();
      mockedInvoke.mockReset();
      mockedCaptureError.mockClear();
      mockedInvoke.mockRejectedValue(new Error(message));
      let caught: unknown;
      try {
        await resolveStpPlaybackSource(makeStpTrack());
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(StpPlaybackError);
      expect(stpPlaybackMessageKey(caught)).toBe(key);
      const logged = JSON.stringify(mockedCaptureError.mock.calls);
      const code = message.split(" ")[0] ?? "";
      expect(logged).toContain(
        `video-source-2-open-stream-failed:${code}`,
      );
      expect(logged).not.toContain("stp-");
      expect(logged).not.toContain("[hx]");
      expect(logged).not.toContain("[resolve]");
      expect(logged).not.toContain("[base]");
      expect(logged).not.toContain("[embed]");
    }
  });

  it("rejects legacy fallback show ids and sourceUnavailable tracks before invoking Rust", async () => {
    const fallback = makeStpTrack();
    fallback.stp = {
      slug: "vs2_0123456789abcdef",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    };
    await expect(resolveStpPlaybackSource(fallback)).rejects.toMatchObject({
      kind: "source_unavailable",
    });
    const unavailable = makeStpTrack({ sourceUnavailable: true });
    await expect(resolveStpPlaybackSource(unavailable)).rejects.toMatchObject({
      kind: "source_unavailable",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(stpPlaybackMessageKey(new StpPlaybackError("source_unavailable"))).toBe(
      "stp.playback.unavailable",
    );
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});

describe("sieutamphimPlayback — switch, close, release", () => {
  it("switchStpSource re-opens and closes the previous session only after success", async () => {
    mockedInvoke.mockImplementation((command: string) => {
      if (command === STP_OPEN_STREAM_COMMAND) {
        return Promise.resolve(
          getCurrentStpPlayback() === null
            ? makeHandle()
            : makeHandle({
                url: STREAM_B,
                quality: "720p",
                server: "hx",
              }),
        );
      }
      return Promise.resolve(undefined);
    });
    const track = makeStpTrack();
    await resolveStpPlaybackSource(track);

    const next = await switchStpSource(track, { quality: "720" });

    expect(next).toMatchObject({ quality: "720", url: STREAM_B });
    const openCalls = invokeCalls(STP_OPEN_STREAM_COMMAND);
    expect(openCalls[openCalls.length - 1]).toEqual({
      showId: "vs2_aaaaaaaaaaaaaaaaaaaaaaaa",
      ep: "tap-1",
      server: null,
      quality: "720",
    });
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
    expect(getCurrentStpPlayback()?.url).toBe(STREAM_B);
  });

  it("keeps the previous session untouched and logs only the code when a switch fails", async () => {
    mockedInvoke.mockResolvedValueOnce(makeHandle());
    const track = makeStpTrack();
    await resolveStpPlaybackSource(track);
    mockedInvoke.mockClear();
    mockedCaptureError.mockClear();

    mockedInvoke.mockRejectedValue(
      new Error(
        "quality_unavailable [hx]: upstream https://secret.example/token",
      ),
    );
    await expect(
      switchStpSource(track, { quality: "720" }),
    ).rejects.toMatchObject({ rustCode: "quality_unavailable" });

    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([]);
    expect(getCurrentStpPlayback()?.url).toBe(STREAM_A);
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain(
      "video-source-2-open-stream-failed:quality_unavailable",
    );
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("secret.example");
  });

  it("closes a stream best-effort and logs failures without the URL", async () => {
    mockedInvoke.mockRejectedValue(new Error("close exploded"));
    await expect(closeStpStream(STREAM_A)).resolves.toBeUndefined();
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
    expect(mockedCaptureError).toHaveBeenCalled();
    expect(JSON.stringify(mockedCaptureError.mock.calls)).not.toContain(
      STREAM_A,
    );
  });

  it("releaseStpPlayback is idempotent and only closes the matching track", async () => {
    mockedInvoke.mockResolvedValue(makeHandle());
    await resolveStpPlaybackSource(makeStpTrack());
    mockedInvoke.mockClear();

    releaseStpPlayback("other-track");
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([]);
    expect(getCurrentStpPlayback()).not.toBeNull();

    releaseStpPlayback("stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1");
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
    expect(getCurrentStpPlayback()).toBeNull();

    releaseStpPlayback("stp:vs2_aaaaaaaaaaaaaaaaaaaaaaaa:tap-1");
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
  });

  it("does not close the same URL twice when re-resolving the same episode", async () => {
    mockedInvoke.mockResolvedValue(makeHandle());
    const track = makeStpTrack();
    await resolveStpPlaybackSource(track);
    await resolveStpPlaybackSource(track);
    expect(invokeCalls(STP_CLOSE_STREAM_COMMAND)).toEqual([]);
  });
});
