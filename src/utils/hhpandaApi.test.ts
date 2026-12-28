// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_FETCH_SHOW_COMMAND,
  HHPANDA_FETCH_SHOW_TIMEOUT_MS,
  HHPANDA_LIST_SHOWS_COMMAND,
  HHPANDA_LIST_SHOWS_TIMEOUT_MS,
  HhpandaApiError,
  hhpandaFetchShow,
  hhpandaListShows,
} from "./hhpandaApi";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("hhpandaApi", () => {
  it("never invokes Tauri commands while the gate is off", async () => {
    await expect(hhpandaListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(hhpandaFetchShow("tien-nghich")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("lists shows through hhpanda_list_shows and normalizes valid entries", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      {
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        url: "https://hhpanda.st/tien-nghich",
        postId: 17625,
        modified: "2026-10-04T17:09:34",
      },
      { slug: "bad/slug", title: "bad", url: "x" },
    ]);
    const items = await hhpandaListShows();
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_LIST_SHOWS_COMMAND);
    expect(items).toEqual([
      {
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        url: "https://hhpanda.st/tien-nghich",
        postId: 17625,
        modified: "2026-10-04T17:09:34",
      },
    ]);
  });

  it("fetches a show through hhpanda_fetch_show with camelCase args", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      postId: "59",
      episodes: [
        {
          postId: "59",
          ep: "tap-173",
          sv: 1,
          href: "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html",
          label: "Tập 173",
        },
        { postId: "59", ep: "tap-173", sv: 9, href: "x" },
      ],
    });
    const detail = await hhpandaFetchShow("tien-nghich");
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_FETCH_SHOW_COMMAND, {
      slugOrUrl: "tien-nghich",
    });
    expect(detail.slug).toBe("tien-nghich");
    expect(detail.episodes).toHaveLength(1);
    expect(detail.episodes[0]).toMatchObject({ sv: 1, ep: "tap-173" });
  });

  it("classifies malformed responses as parse errors and logs", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({ not: "an array" });
    await expect(hhpandaListShows()).rejects.toMatchObject({ kind: "parse" });
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.level).toBe("warn");
    expect(lastLog?.source).toBe("hhpanda");
    expect(lastLog?.message).toContain("parse");
  });

  it("classifies command failures and logs without input/secret", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("list_failed [list_shows]: page=1 HTTP 500");
    const error = await hhpandaListShows().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(HhpandaApiError);
    expect((error as HhpandaApiError).kind).toBe("command");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpanda",
        message: "hhpanda-list-shows-failed:command",
      }),
    );
  });

  it("times out when the command never settles", async () => {
    setHhpandaGateEnabled(true);
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const listPromise = hhpandaListShows().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(HHPANDA_LIST_SHOWS_TIMEOUT_MS);
    const listError = await listPromise;
    expect((listError as HhpandaApiError).kind).toBe("timeout");

    const showPromise = hhpandaFetchShow("tien-nghich").catch(
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(HHPANDA_FETCH_SHOW_TIMEOUT_MS);
    const showError = await showPromise;
    expect((showError as HhpandaApiError).kind).toBe("timeout");
  });
});
