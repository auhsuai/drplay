// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  sieutamphimFetchShow,
  sieutamphimFetchUpdates,
  sieutamphimListShows,
  StpApiError,
  STP_FETCH_SHOW_COMMAND,
  STP_FETCH_SHOW_TIMEOUT_MS,
  STP_FETCH_UPDATES_COMMAND,
  STP_LIST_SHOWS_COMMAND,
  STP_LIST_SHOWS_TIMEOUT_MS,
} from "./sieutamphimApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs2_1234567890abcdef12345678";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("sieutamphimApi gate guard", () => {
  it("never invokes any command while the shared gate is off", async () => {
    await expect(sieutamphimListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(sieutamphimFetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("sieutamphimApi normalization", () => {
  beforeEach(() => {
    setHhpandaGateEnabled(true);
  });

  it("normalizes opaque-ID summaries and drops malformed/duplicate rows", async () => {
    mockedInvoke.mockResolvedValue([
      {
        id: SHOW_ID,
        title: "Show A",
        lastmod: "2026-12-01",
        hasCover: true,
      },
      { id: SHOW_ID, title: "Duplicate" },
      { id: "bad/slug", title: "Bad" },
      { id: "vs2_short" },
      { id: "vs2_1234567890abcdef12345678", title: "Missing title" },
    ]);
    const list = await sieutamphimListShows();
    expect(mockedInvoke).toHaveBeenCalledWith(STP_LIST_SHOWS_COMMAND, {});
    expect(list).toEqual([
      {
        slug: SHOW_ID,
        title: "Show A",
        lastmod: "2026-12-01",
        hasCover: true,
      },
    ]);
  });

  it("normalizes update pages and passes the cursor", async () => {
    mockedInvoke.mockResolvedValueOnce({
      shows: [{ id: SHOW_ID, title: "Show A", hasCover: true }],
      latestModified: "2026-12-28T11:18:42+00:00",
    });
    const page = await sieutamphimFetchUpdates("2026-12-27T00:00:00+00:00");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_FETCH_UPDATES_COMMAND, {
      modifiedAfter: "2026-12-27T00:00:00+00:00",
    });
    expect(page.shows[0]).toEqual({
      slug: SHOW_ID,
      title: "Show A",
      hasCover: true,
    });
    expect(page.latestModified).toBe("2026-12-28T11:18:42+00:00");

    mockedInvoke.mockResolvedValueOnce({ shows: [] });
    await expect(sieutamphimFetchUpdates(null)).resolves.toEqual({ shows: [] });
    expect(mockedInvoke).toHaveBeenLastCalledWith(STP_FETCH_UPDATES_COMMAND, {
      modifiedAfter: null,
    });

    mockedInvoke.mockResolvedValueOnce({ nope: true });
    await expect(sieutamphimFetchUpdates(null)).rejects.toMatchObject({
      kind: "parse",
    });
  });

  it("fetches detail by opaque ID and normalizes episodes", async () => {
    mockedInvoke.mockResolvedValue({
      id: SHOW_ID,
      title: "Show A",
      hasCover: true,
      episodes: [
        {
          ep: "1",
          label: "Tập 1",
          servers: ["hx", "kp"],
          hasHx: true,
          hasKp: true,
        },
        { ep: "bad/ep", servers: [], hasHx: false, hasKp: false },
        { ep: "2", servers: ["hx"], hasHx: true, hasKp: false },
      ],
    });
    const detail = await sieutamphimFetchShow(SHOW_ID);
    expect(mockedInvoke).toHaveBeenCalledWith(STP_FETCH_SHOW_COMMAND, {
      showId: SHOW_ID,
    });
    expect(detail.slug).toBe(SHOW_ID);
    expect(detail.hasCover).toBe(true);
    expect(detail.episodes).toEqual([
      {
        ep: "1",
        label: "Tập 1",
        servers: ["hx", "kp"],
        hasHx: true,
        hasKp: true,
      },
      { ep: "2", servers: ["hx"], hasHx: true, hasKp: false },
    ]);
  });

  it("classifies malformed payloads and command failures without logging secrets", async () => {
    mockedInvoke.mockResolvedValueOnce({ nope: true });
    await expect(sieutamphimFetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "parse",
    });
    mockedInvoke.mockRejectedValueOnce("network_error for secret-url");
    let error: unknown;
    try {
      await sieutamphimFetchShow(SHOW_ID);
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(StpApiError);
    expect(error instanceof StpApiError ? error.kind : null).toBe("command");
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("video-source-2-fetch-show-failed:command");
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("secret-url");
  });

  it("maps unknown show id to a friendly unknown_show kind without leaking the raw error", async () => {
    mockedInvoke.mockRejectedValueOnce(
      "unknown_show_id [show_id]: show not in registry",
    );
    let error: unknown;
    try {
      await sieutamphimFetchShow(SHOW_ID);
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(StpApiError);
    expect(error instanceof StpApiError ? error.kind : null).toBe(
      "unknown_show",
    );
    expect(error instanceof Error ? error.message : "").not.toContain(
      "invalid_input",
    );
    expect(error instanceof Error ? error.message : "").not.toContain(
      "unknown show id",
    );
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("video-source-2-fetch-show-failed:unknown_show");
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("invalid_input");
  });

  it("maps legacy invalid_id_format to a distinct friendly kind without leaking raw ids", async () => {
    mockedInvoke.mockRejectedValueOnce(
      "invalid_id_format [show_id]: legacy or malformed show id",
    );
    let error: unknown;
    try {
      await sieutamphimFetchShow("vs2_0123456789abcdef");
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(StpApiError);
    expect(error instanceof StpApiError ? error.kind : null).toBe(
      "invalid_id_format",
    );
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain(
      "video-source-2-fetch-show-failed:invalid_id_format",
    );
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("vs2_0123456789abcdef");
  });

  it("times out slow commands with timeout kind", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => undefined));
    const pending = sieutamphimListShows();
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(STP_LIST_SHOWS_TIMEOUT_MS);
    await assertion;
  });

  it("allows cold-start discovery time for fetch-show", async () => {
    expect(STP_FETCH_SHOW_TIMEOUT_MS).toBe(65_000);
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => undefined));
    const pending = sieutamphimFetchShow(SHOW_ID);
    const assertion = expect(pending).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(65_000);
    await assertion;
  });
});
