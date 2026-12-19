import { afterEach, describe, expect, it, vi } from "vitest";
import swSource from "../../public/sw.js?raw";

// Behavioral tests for the Drive resource-key header on the SW stream path.
// Link-shared files need `X-Goog-Drive-Resource-Keys: <fileId>/<resourceKey>`
// on every googleapis.com request; files without a key stay byte-identical.

type SwListener = (event: unknown) => void;

function makeSw() {
  const listeners = new Map<string, SwListener>();
  const fakeSelf: Record<string, unknown> = {
    addEventListener: (type: string, handler: SwListener) => {
      listeners.set(type, handler);
    },
    skipWaiting: vi.fn(),
    clients: { matchAll: vi.fn(() => []), claim: vi.fn() },
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call -- deliberate: runs the raw sw.js text in a sandboxed scope with a fake `self`
  new Function("self", swSource)(fakeSelf);
  return {
    emit: (type: string, event: unknown) => listeners.get(type)?.(event),
  };
}

function makeFetchEvent(url: string) {
  const request = new Request(url, { headers: { Range: "bytes=0-" } });
  return { request, respondWith: vi.fn() };
}

function upstreamRequests(fetchMock: ReturnType<typeof vi.fn>): Request[] {
  return fetchMock.mock.calls.map(([input]) => input as Request);
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sw.js /drive-stream/ resourceKey header", () => {
  it("sends X-Goog-Drive-Resource-Keys when the URL carries resourceKey", async () => {
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const ev = makeFetchEvent(
      "http://localhost/drive-stream/abc?ext=mp3&resourceKey=rk-1",
    );
    sw.emit("message", { data: { type: "UPDATE_TOKEN", token: "tok" } });
    sw.emit("fetch", ev);
    await (ev.respondWith.mock.calls[0]?.[0] as Promise<Response>);

    const req = upstreamRequests(fetchMock)[0];
    expect(req?.url).toBe(
      "https://www.googleapis.com/drive/v3/files/abc?alt=media",
    );
    expect(req?.headers.get("X-Goog-Drive-Resource-Keys")).toBe("abc/rk-1");
  });

  it("does not send the header when resourceKey is absent or empty", async () => {
    for (const suffix of [
      "",
      "?ext=mp3",
      "?ext=mp3&resourceKey=",
      "?resourceKey=%20",
    ]) {
      const sw = makeSw();
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const ev = makeFetchEvent(`http://localhost/drive-stream/abc${suffix}`);
      sw.emit("message", { data: { type: "UPDATE_TOKEN", token: "tok" } });
      sw.emit("fetch", ev);
      await (ev.respondWith.mock.calls[0]?.[0] as Promise<Response>);

      const req = upstreamRequests(fetchMock)[0];
      expect(req?.headers.has("X-Goog-Drive-Resource-Keys")).toBe(false);
      expect(req?.url).toBe(
        "https://www.googleapis.com/drive/v3/files/abc?alt=media",
      );
    }
  });

  it("sends the header on PREFETCH_TRACK when the message carries resourceKey", async () => {
    const sw = makeSw();
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response("body", { status: 206 })),
      );
    vi.stubGlobal("fetch", fetchMock);

    sw.emit("message", { data: { type: "UPDATE_TOKEN", token: "tok" } });
    sw.emit("message", {
      data: { type: "PREFETCH_TRACK", fileId: "abc", resourceKey: "rk-1" },
    });
    await flush();

    const req = upstreamRequests(fetchMock)[0];
    expect(req?.headers.get("X-Goog-Drive-Resource-Keys")).toBe("abc/rk-1");
  });
});
