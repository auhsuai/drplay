// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_CACHE_COVER_COMMAND,
  HHPANDA_FETCH_SHOW_COMMAND,
  HHPANDA_FETCH_UPDATES_COMMAND,
  HHPANDA_LIST_SHOWS_COMMAND,
  HHPANDA_SEARCH_SHOWS_COMMAND,
  HhpandaApiError,
  hhpandaCacheCover,
  hhpandaFetchShow,
  hhpandaFetchUpdates,
  hhpandaListShows,
  hhpandaSearchShows,
} from "./hhpandaApi";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs1_1234567890abcdef12345678";
const EP_ID = "ve1_1234567890abcdef12345678";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
});

describe("hhpandaApi", () => {
  it("refuses to call Tauri while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    await expect(hhpandaListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("normalizes opaque-ID summaries and never expects URLs", async () => {
    mockedInvoke.mockResolvedValue([
      {
        id: SHOW_ID,
        title: "Show A",
        enName: "Show A EN",
        modified: "2026-12-01T10:00:00",
        hasCover: true,
      },
      { id: SHOW_ID, title: "Duplicate" },
      { id: "../slug", title: "Bad" },
      { id: "vs1_short" },
    ]);

    const result = await hhpandaListShows();

    expect(result).toEqual([
      {
        slug: SHOW_ID,
        title: "Show A",
        enName: "Show A EN",
        modified: "2026-12-01T10:00:00",
        hasCover: true,
      },
    ]);
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_LIST_SHOWS_COMMAND);
  });

  it("normalizes update pages", async () => {
    mockedInvoke.mockResolvedValue({
      shows: [{ id: SHOW_ID, title: "Show A", hasCover: false }],
      latestModified: "2026-12-02T00:00:00",
    });
    const page = await hhpandaFetchUpdates("2026-12-01T00:00:00");
    expect(page.shows[0]?.slug).toBe(SHOW_ID);
    expect(page.latestModified).toBe("2026-12-02T00:00:00");
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_FETCH_UPDATES_COMMAND, {
      modifiedAfter: "2026-12-01T00:00:00",
    });
  });

  it("fetches show detail by opaque ID and normalizes episode IDs", async () => {
    mockedInvoke.mockResolvedValue({
      id: SHOW_ID,
      title: "Show A",
      hasCover: true,
      episodes: [
        {
          id: EP_ID,
          ep: "tap-1",
          sv: 1,
          label: "Tập 1",
        },
        { id: "bad/url", ep: "tap-2", sv: 1 },
      ],
    });

    const detail = await hhpandaFetchShow(SHOW_ID);

    expect(detail).toEqual({
      slug: SHOW_ID,
      title: "Show A",
      hasCover: true,
      episodes: [{ id: EP_ID, ep: "tap-1", sv: 1, label: "Tập 1" }],
    });
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_FETCH_SHOW_COMMAND, {
      showId: SHOW_ID,
    });
  });

  it("searches trimmed queries and keeps server order", async () => {
    mockedInvoke.mockResolvedValue([
      { id: SHOW_ID, title: "A" },
      { id: "vs1_abcdefabcdefabcdefabcdef", title: "B" },
    ]);
    const result = await hhpandaSearchShows("  show  ");
    expect(result.map((item) => item.title)).toEqual(["A", "B"]);
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_SEARCH_SHOWS_COMMAND, {
      query: "show",
    });
    await expect(hhpandaSearchShows("   ")).resolves.toEqual([]);
  });

  it("caches covers by opaque ID only", async () => {
    mockedInvoke.mockResolvedValue("C:\\data\\hhpanda-covers\\vs1_123.jpg");
    await expect(hhpandaCacheCover(SHOW_ID)).resolves.toBe(
      "C:\\data\\hhpanda-covers\\vs1_123.jpg",
    );
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_CACHE_COVER_COMMAND, {
      id: SHOW_ID,
    });
  });

  it("classifies cover_not_found without capturing a warning", async () => {
    mockedInvoke.mockRejectedValue("cover_not_found [fetch]: missing");
    await expect(hhpandaCacheCover(SHOW_ID)).rejects.toMatchObject({
      kind: "cover_not_found",
    });
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("reports malformed payloads and command failures without leaking them", async () => {
    mockedInvoke.mockResolvedValue({ wrong: "shape" });
    await expect(hhpandaListShows()).rejects.toMatchObject({ kind: "parse" });
    mockedInvoke.mockRejectedValue(new Error("boom"));
    await expect(hhpandaListShows()).rejects.toMatchObject({ kind: "command" });
    expect(mockedCaptureError).toHaveBeenCalled();
  });

  it("times out bounded command calls", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const pending = hhpandaFetchShow(SHOW_ID);
    const assertion = expect(pending).rejects.toBeInstanceOf(HhpandaApiError);
    await vi.advanceTimersByTimeAsync(25_000);
    await assertion;
    vi.useRealTimers();
  });
});
