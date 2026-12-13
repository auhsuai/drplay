/**
 * HTTP client of the R2 sync documents.
 *
 * `fetch` is always stubbed: nothing here may touch a real network, and every
 * assertion is about the WIRE CONTRACT (status mapping, conditional headers,
 * ETag normalisation) that the Worker in `sync-worker/` already implements.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SYNC_CAS_MAX_ATTEMPTS,
  SYNC_REQUEST_TIMEOUT_MS,
  __setSyncWorkerUrlForTests,
  deleteAllDocs,
  getDoc,
  putDoc,
  putDocWithCas,
} from "./syncClient";

interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const WORKER_URL = "https://sync.example.test";
const TOKEN = "test-access-token-value";

const fetchMock =
  vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

function jsonResponse(status: number, body: unknown, etag?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(JSON.stringify(body), { status, headers });
}

function emptyResponse(status: number, etag?: string): Response {
  const headers: Record<string, string> = {};
  if (etag !== undefined) headers["ETag"] = etag;
  return new Response(null, { status, headers });
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
}

function requestAt(index: number): RecordedRequest {
  const call = fetchMock.mock.calls[index];
  if (call === undefined)
    throw new Error(`missing fetch call #${String(index)}`);
  const [input, init] = call;
  if (typeof input !== "string") {
    throw new Error("expected the client to fetch a string URL");
  }
  return {
    url: input,
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
  };
}

function methodSequence(): string[] {
  return fetchMock.mock.calls.map((call) => call[1]?.method ?? "GET");
}

/** The `keepalive` flag of call #index (undefined when the client omits it). */
function keepaliveAt(index: number): boolean | undefined {
  const call = fetchMock.mock.calls[index];
  if (call === undefined)
    throw new Error(`missing fetch call #${String(index)}`);
  return call[1]?.keepalive;
}

beforeEach(() => {
  fetchMock.mockReset();
  captureErrorMock.mockClear();
  __setSyncWorkerUrlForTests(WORKER_URL);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getDoc", () => {
  it("reports not-configured without calling fetch when no Worker is set", async () => {
    __setSyncWorkerUrlForTests("");

    const result = await getDoc("settings", TOKEN);

    expect(result).toEqual({ status: "failure", reason: "not-configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("parses a 200 body and strips the quotes from the ETag", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { v: 1, hello: "world" }, 'W/"abc123"'),
    );

    const result = await getDoc<{ v: number; hello: string }>(
      "settings",
      TOKEN,
    );

    expect(result).toEqual({
      status: "ok",
      data: { v: 1, hello: "world" },
      etag: "abc123",
    });

    const request = requestAt(0);
    expect(request.url).toBe(`${WORKER_URL}/v1/settings`);
    expect(request.method).toBe("GET");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(request.headers.get("Cache-Control")).toBe("no-cache");
    expect(request.headers.get("If-None-Match")).toBeNull();
  });

  it("sends the quoted If-None-Match and maps 304 to unchanged", async () => {
    fetchMock.mockResolvedValue(emptyResponse(304, '"e1"'));

    const result = await getDoc("history-watch", TOKEN, { etag: "e1" });

    expect(result).toEqual({ status: "unchanged" });
    const request = requestAt(0);
    expect(request.url).toBe(`${WORKER_URL}/v1/history?part=watch`);
    expect(request.headers.get("If-None-Match")).toBe('"e1"');
  });

  it("builds the collections history URL", async () => {
    fetchMock.mockResolvedValue(emptyResponse(404));

    await getDoc("history-collections", TOKEN);

    expect(requestAt(0).url).toBe(`${WORKER_URL}/v1/history?part=collections`);
  });

  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [413, "too-large"],
    [500, "server"],
    [503, "server"],
    [418, "bad-response"],
  ])("maps HTTP %i to %s", async (status, reason) => {
    fetchMock.mockResolvedValue(emptyResponse(status));

    const result = await getDoc("settings", TOKEN);

    expect(result).toEqual({ status: "failure", reason });
  });

  it("does not treat a 404 as a failure", async () => {
    fetchMock.mockResolvedValue(emptyResponse(404));

    const result = await getDoc("settings", TOKEN);

    expect(result).toEqual({ status: "missing" });
  });

  it("maps an unparsable 200 body to bad-response", async () => {
    fetchMock.mockResolvedValue(
      new Response("not json", { status: 200, headers: { ETag: '"e1"' } }),
    );

    const result = await getDoc("settings", TOKEN);

    expect(result).toEqual({ status: "failure", reason: "bad-response" });
  });

  it("maps a 200 without an ETag to bad-response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { v: 1 }));

    const result = await getDoc("settings", TOKEN);

    expect(result).toEqual({ status: "failure", reason: "bad-response" });
  });
});

describe("putDoc", () => {
  it("maps 412 to conflict", async () => {
    fetchMock.mockResolvedValue(emptyResponse(412));

    const result = await putDoc("settings", { v: 1 }, TOKEN, null);

    expect(result).toEqual({ status: "conflict" });
  });

  it("returns the ETag of a successful write", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { ok: true, etag: "body-etag" }, '"header-etag"'),
    );

    const result = await putDoc("settings", { v: 1 }, TOKEN, null);

    expect(result).toEqual({ status: "ok", etag: "header-etag" });
    const request = requestAt(0);
    expect(request.method).toBe("PUT");
    expect(request.headers.get("Content-Type")).toContain("application/json");
    expect(request.headers.get("If-Match")).toBeNull();
    expect(request.headers.get("If-None-Match")).toBeNull();
  });

  it("falls back to the body ETag when the header is missing", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true, etag: "e7" }));

    const result = await putDoc("settings", { v: 1 }, TOKEN, null);

    expect(result).toEqual({ status: "ok", etag: "e7" });
  });

  it("sends If-None-Match: * for a create and a quoted If-Match otherwise", async () => {
    fetchMock.mockResolvedValue(emptyResponse(200, '"e9"'));

    await putDoc("settings", { v: 1 }, TOKEN, { create: true });
    expect(requestAt(0).headers.get("If-None-Match")).toBe("*");
    expect(requestAt(0).headers.get("If-Match")).toBeNull();

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(emptyResponse(200, '"e9"'));

    await putDoc("settings", { v: 1 }, TOKEN, { etag: "e9" });
    expect(requestAt(0).headers.get("If-Match")).toBe('"e9"');
    expect(requestAt(0).headers.get("If-None-Match")).toBeNull();
  });
});

describe("putDocWithCas", () => {
  it("retries once after a conflict and succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { v: 1, n: 0 }, '"e1"'))
      .mockResolvedValueOnce(emptyResponse(412))
      .mockResolvedValueOnce(jsonResponse(200, { v: 1, n: 0 }, '"e1"'))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, etag: "e2" }));

    const result = await putDocWithCas<{ v: number; n: number }>(
      "settings",
      TOKEN,
      (remote) => ({ v: 1, n: (remote?.n ?? 0) + 1 }),
    );

    expect(result).toEqual({ status: "ok", etag: "e2" });
    expect(methodSequence()).toEqual(["GET", "PUT", "GET", "PUT"]);
    expect(requestAt(1).headers.get("If-Match")).toBe('"e1"');
    expect(requestAt(3).headers.get("If-Match")).toBe('"e1"');
  });

  it("creates on a missing document instead of using If-Match", async () => {
    fetchMock
      .mockResolvedValueOnce(emptyResponse(404))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, etag: "new" }));

    const result = await putDocWithCas<{ v: number }>(
      "settings",
      TOKEN,
      () => ({ v: 1 }),
    );

    expect(result).toEqual({ status: "ok", etag: "new" });
    expect(requestAt(1).headers.get("If-None-Match")).toBe("*");
  });

  it("gives up after the configured attempt budget", async () => {
    for (let attempt = 0; attempt < SYNC_CAS_MAX_ATTEMPTS; attempt++) {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, { v: 1 }, '"e1"'))
        .mockResolvedValueOnce(emptyResponse(412));
    }

    const result = await putDocWithCas<{ v: number }>(
      "settings",
      TOKEN,
      () => ({ v: 1 }),
    );

    expect(result).toEqual({ status: "conflict" });
    expect(fetchMock).toHaveBeenCalledTimes(SYNC_CAS_MAX_ATTEMPTS * 2);
    expect(methodSequence()).toEqual([
      "GET",
      "PUT",
      "GET",
      "PUT",
      "GET",
      "PUT",
    ]);
  });

  it("skips the write entirely when merge returns null", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { v: 1 }, '"e1"'));

    const result = await putDocWithCas<{ v: number }>(
      "settings",
      TOKEN,
      () => null,
    );

    expect(result).toEqual({ status: "unchanged" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns a read failure without attempting a write", async () => {
    fetchMock.mockResolvedValueOnce(emptyResponse(401));

    const result = await putDocWithCas<{ v: number }>(
      "settings",
      TOKEN,
      () => ({ v: 1 }),
    );

    expect(result).toEqual({ status: "failure", reason: "unauthorized" });
    expect(methodSequence()).toEqual(["GET"]);
  });
});

describe("deleteAllDocs", () => {
  it("DELETEs /v1/all and reports success on 200", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true, deleted: 3 }));

    const result = await deleteAllDocs(TOKEN);

    expect(result).toEqual({ ok: true });
    const request = requestAt(0);
    expect(request.url).toBe(`${WORKER_URL}/v1/all`);
    expect(request.method).toBe("DELETE");
    expect(request.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    // Nothing is written, so no conditional write headers are sent.
    expect(request.headers.get("If-Match")).toBeNull();
    expect(request.headers.get("If-None-Match")).toBeNull();
  });

  it.each([
    [401, "unauthorized"],
    [403, "unauthorized"],
    [500, "server"],
    [418, "bad-response"],
  ])("maps HTTP %i to %s", async (status, reason) => {
    fetchMock.mockResolvedValue(emptyResponse(status));

    const result = await deleteAllDocs(TOKEN);

    expect(result).toEqual({ ok: false, reason });
  });

  it("maps a transport error to network", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    const result = await deleteAllDocs(TOKEN);

    expect(result).toEqual({ ok: false, reason: "network" });
  });

  it("reports not-configured without a request when no Worker is set", async () => {
    __setSyncWorkerUrlForTests("");

    const result = await deleteAllDocs(TOKEN);

    expect(result).toEqual({ ok: false, reason: "not-configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("keepalive", () => {
  it("is off by default and true only when asked for", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { v: 1 }, '"e1"'));
    await putDoc("settings", { v: 1 }, TOKEN, null);
    expect(keepaliveAt(0)).toBeFalsy();

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(jsonResponse(200, { v: 1 }, '"e1"'));
    await putDoc("settings", { v: 1 }, TOKEN, null, { keepalive: true });
    expect(keepaliveAt(0)).toBe(true);
  });

  it("reaches the read that starts a CAS write", async () => {
    fetchMock
      .mockResolvedValueOnce(emptyResponse(404))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, etag: "e1" }));

    await putDocWithCas<{ v: number }>("settings", TOKEN, () => ({ v: 1 }), {
      keepalive: true,
    });

    expect(keepaliveAt(0)).toBe(true);
    expect(keepaliveAt(1)).toBe(true);
  });
});

describe("timeout", () => {
  it("aborts after SYNC_REQUEST_TIMEOUT_MS and clears the timer", async () => {
    vi.useFakeTimers();
    const signals: (AbortSignal | null)[] = [];

    fetchMock.mockImplementation((_input, init) => {
      signals.push(init?.signal ?? null);
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === null || signal === undefined) {
          reject(new Error("no abort signal"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });

    const pending = getDoc("settings", TOKEN);
    await vi.advanceTimersByTimeAsync(SYNC_REQUEST_TIMEOUT_MS);
    const result = await pending;

    expect(result).toEqual({ status: "failure", reason: "network" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("logging", () => {
  it("never puts the access token in a logged message", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await getDoc("settings", TOKEN);

    fetchMock.mockResolvedValueOnce(emptyResponse(401));
    await getDoc("settings", TOKEN);

    fetchMock.mockResolvedValueOnce(emptyResponse(503));
    await getDoc("settings", TOKEN);

    __setSyncWorkerUrlForTests("");
    await getDoc("settings", TOKEN);

    const messages = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain("Bearer");
    }
    expect(messages.every((message) => message.includes("settings"))).toBe(
      true,
    );
    expect(
      captureErrorMock.mock.calls.every(
        (call) => call[0].source === "sync/syncClient",
      ),
    ).toBe(true);
  });
});
