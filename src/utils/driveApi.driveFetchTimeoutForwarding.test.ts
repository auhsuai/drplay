import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  driveFetch,
} from "./driveApi";
import { fetchWithAuth } from "./apiClient";
import { fetchCallAt, makeResponse } from "./driveApi.testUtils";


// Mock the auth-bound transport so we can simulate Drive API responses and
// exercise driveFetch's retry/backoff path without real network calls.
vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorLog")>()),
  captureError: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchWithAuth);

describe("driveFetch forwards timeoutMs to fetchWithAuth", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("forwards the default 20s timeoutMs when the caller passes none", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(200));

    const res = await driveFetch("https://www.googleapis.com/drive/v3/files");

    expect(res.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const firstCall = fetchCallAt(0);
    const opts = firstCall[1] as RequestInit & {
      timeoutMs?: number;
    };
    expect(opts.timeoutMs).toBe(20000);
  });

  it("forwards an explicit caller timeoutMs override", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(200));

    const res = await driveFetch(
      "https://www.googleapis.com/drive/v3/files",
      {},
      5000,
    );

    expect(res.status).toBe(200);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    const firstCall = fetchCallAt(0);
    const opts = firstCall[1] as RequestInit & {
      timeoutMs?: number;
    };
    expect(opts.timeoutMs).toBe(5000);
  });
});
