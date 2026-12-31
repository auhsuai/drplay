// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  source3CacheCover,
  source3FetchShow,
  source3ListShows,
  source3SearchShows,
  Source3ApiError,
  SOURCE3_CACHE_COVER_COMMAND,
  SOURCE3_FETCH_SHOW_COMMAND,
  SOURCE3_LIST_SHOWS_COMMAND,
  SOURCE3_SEARCH_SHOWS_COMMAND,
} from "./source3Api";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("source3Api gate and normalization", () => {
  it("never invokes commands while the shared gate is off", async () => {
    await expect(source3ListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(source3FetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([]);
    await source3ListShows();
    expect(mockedInvoke).toHaveBeenCalledWith(SOURCE3_LIST_SHOWS_COMMAND, {});
  });

  it("normalizes summaries, drops malformed/duplicate rows and never leaks raw URLs", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      {
        id: SHOW_ID,
        title: "Dragon Ball",
        originTitle: "Dragon Ball",
        year: 1986,
        episodeBadge: "167 tập",
        langBadge: "Vietsub",
        hasCover: true,
        poster: "https://raw.invalid/poster.jpg",
      },
      { id: SHOW_ID, title: "Duplicate" },
      { id: "vs3_short", title: "Bad" },
      { id: SHOW_ID, title: "" },
    ]);
    const list = await source3ListShows();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      slug: SHOW_ID,
      title: "Dragon Ball",
      originTitle: "Dragon Ball",
      year: 1986,
      episodeBadge: "167 tập",
      langBadge: "Vietsub",
      hasCover: true,
    });
    expect(JSON.stringify(list)).not.toContain("http");
    expect(JSON.stringify(list)).not.toContain("raw.invalid");

    mockedInvoke.mockResolvedValue([{ id: SHOW_ID, title: "Found" }]);
    await expect(source3SearchShows("  dragon  ")).resolves.toHaveLength(1);
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      SOURCE3_SEARCH_SHOWS_COMMAND,
      { query: "dragon" },
    );
    await expect(source3SearchShows("   ")).resolves.toEqual([]);
  });

  it("normalizes detail and hides non-playable/non-canonical choices and empty servers", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      id: SHOW_ID,
      title: "Dragon Ball",
      quality: "FHD",
      lang: "Vietsub",
      content: "desc",
      categories: ["Action", 5],
      countries: ["Japan"],
      episodeCurrent: "Tập 11",
      episodeTotal: 167,
      hasCover: true,
      servers: [
        {
          key: "kk:vietsub",
          label: "KK - Vietsub",
          kind: "hls",
          episodeCount: 167,
        },
        {
          key: "kk:long-tieng",
          label: "KK - Lồng Tiếng",
          kind: "hls",
          episodeCount: 98,
        },
        {
          key: "vm:vietsub-1",
          label: "VM - Vietsub #1",
          kind: "wrapped_hls",
          episodeCount: 12,
        },
        { key: "nc:x", label: "NC", kind: "other", episodeCount: 5 },
      ],
      episodes: [
        {
          key: "11",
          label: "Tập 11",
          choices: [
            {
              id: EPISODE_ID,
              serverKey: "kk:vietsub",
              serverLabel: "KK - Vietsub",
              kind: "hls",
              playable: true,
            },
            {
              id: "ve3_legacy",
              serverKey: "kk:vietsub",
              serverLabel: "KK - Vietsub",
              kind: "hls",
              playable: true,
            },
            {
              id: EPISODE_ID,
              serverKey: "kk:long-tieng",
              serverLabel: "KK - Lồng Tiếng",
              kind: "hls",
              playable: false,
            },
          ],
        },
      ],
    });
    const detail = await source3FetchShow(SHOW_ID);
    expect(mockedInvoke).toHaveBeenCalledWith(SOURCE3_FETCH_SHOW_COMMAND, {
      showId: SHOW_ID,
    });
    expect(detail.slug).toBe(SHOW_ID);
    expect(detail.categories).toEqual(["Action"]);
    expect(detail.countries).toEqual(["Japan"]);
    expect(detail.servers.map((server) => server.key)).toEqual(["kk:vietsub"]);
    expect(detail.episodes).toEqual([
      {
        key: "11",
        label: "Tập 11",
        choices: [
          {
            id: EPISODE_ID,
            serverKey: "kk:vietsub",
            serverLabel: "KK - Vietsub",
            kind: "hls",
            playable: true,
          },
        ],
      },
    ]);
    expect(JSON.stringify(detail)).not.toContain("http");
    expect(JSON.stringify(detail)).not.toContain("ve3_legacy");
  });

  it("classifies malformed payloads and errors without logging raw data", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValueOnce({ nope: true });
    await expect(source3FetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "parse",
    });

    mockedInvoke.mockRejectedValueOnce(
      "unknown_show_id [show_id]: raw.invalid secret",
    );
    let error: unknown;
    try {
      await source3FetchShow(SHOW_ID);
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(Source3ApiError);
    expect(error instanceof Source3ApiError ? error.kind : null).toBe(
      "unknown_show",
    );
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("video-source-3-fetch-show-failed:unknown_show");
    expect(logged).not.toContain("raw.invalid");
    expect(logged).not.toContain(SHOW_ID);

    mockedInvoke.mockRejectedValueOnce(
      "invalid_id_format [show_id]: raw.invalid",
    );
    await expect(source3FetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "invalid_id_format",
    });

    mockedInvoke.mockRejectedValueOnce(
      "registry_unavailable [registry]: registry unavailable",
    );
    await expect(source3FetchShow(SHOW_ID)).rejects.toMatchObject({
      kind: "registry_unavailable",
    });

    mockedInvoke.mockRejectedValueOnce("cover_not_found [cover]");
    await expect(source3CacheCover(SHOW_ID)).rejects.toMatchObject({
      kind: "cover_not_found",
    });
    mockedInvoke.mockResolvedValueOnce("C:\\data\\source3-covers\\x.webp");
    await expect(source3CacheCover(SHOW_ID)).resolves.toBe(
      "C:\\data\\source3-covers\\x.webp",
    );
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      SOURCE3_CACHE_COVER_COMMAND,
      { id: SHOW_ID },
    );
  });
});
