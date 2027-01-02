import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

import {
  consumeVideoHostSettleResend,
  finishVideoHostSlide,
  getVideoHostSlideMode,
  resetVideoHostSlideState,
  sameRect,
  setVideoHostRect,
  setVideoHostVisible,
  shouldShowVideoHost,
  snapVideoHostSlide,
  startVideoHostSlide,
  toPhysicalRect,
  VIDEO_HOST_COMMANDS,
} from "./videoHost";

function calls(name: string): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === name)
    .map((call) => call[1]);
}

beforeEach(() => {
  resetVideoHostSlideState();
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockResolvedValue(1);
});

describe("toPhysicalRect — CSS px -> physical px", () => {
  it("800x450 CSS at dpr 1.5 → x=150 y=375 w=1200 h=675 (worked example)", () => {
    expect(
      toPhysicalRect({ left: 100, top: 250, width: 800, height: 450 }, 1.5),
    ).toEqual({ x: 150, y: 375, w: 1200, h: 675 });
  });

  it("dpr 1 leaves the CSS values untouched", () => {
    expect(
      toPhysicalRect({ left: 12, top: 34, width: 640, height: 360 }, 1),
    ).toEqual({ x: 12, y: 34, w: 640, h: 360 });
  });

  it("a collapsed box (minimized window) never becomes a rect", () => {
    expect(
      toPhysicalRect({ left: 0, top: 0, width: 0, height: 0 }, 1.5),
    ).toBeNull();
    expect(
      toPhysicalRect({ left: 10, top: 20, width: -5, height: 100 }, 1.5),
    ).toBeNull();
    expect(
      toPhysicalRect({ left: 10, top: 20, width: 100, height: -1 }, 1.5),
    ).toBeNull();
  });

  it("a sub-pixel box that rounds to zero width is dropped, not sent as 0", () => {
    expect(
      toPhysicalRect({ left: 0, top: 0, width: 0.2, height: 10 }, 1),
    ).toBeNull();
  });

  it("a non-finite ratio or rect is dropped (never NaN reaches Rust)", () => {
    expect(
      toPhysicalRect({ left: 0, top: 0, width: 10, height: 10 }, Number.NaN),
    ).toBeNull();
    expect(
      toPhysicalRect({ left: 0, top: 0, width: 10, height: 10 }, 0),
    ).toBeNull();
    expect(
      toPhysicalRect({ left: Number.NaN, top: 0, width: 10, height: 10 }, 1.5),
    ).toBeNull();
  });
});

describe("sameRect — the no-invoke-spam guard", () => {
  it("equal rects match; any difference does not; null never matches", () => {
    const rect = { x: 1, y: 2, w: 3, h: 4 };
    expect(sameRect(null, rect)).toBe(false);
    expect(sameRect({ ...rect }, rect)).toBe(true);
    expect(sameRect({ x: 1, y: 2, w: 3, h: 5 }, rect)).toBe(false);
  });
});

describe("shouldShowVideoHost — the whole visibility rule", () => {
  const shown = {
    hasTrack: true,
    isVideo: true,
    isOpen: true,
    isShellLocked: false,
    hasError: false,
    hasEnded: false,
  };

  const cases: Array<[string, Partial<typeof shown>, boolean]> = [
    ["video + overlay open + healthy -> shown", {}, true],
    ["no track -> hidden", { hasTrack: false }, false],
    ["audio track -> hidden", { isVideo: false }, false],
    ["overlay closed -> hidden", { isOpen: false }, false],
    ["shell locked by a modal -> hidden", { isShellLocked: true }, false],
    [
      "error -> hidden (native content cannot be covered)",
      { hasError: true },
      false,
    ],
    [
      "ended -> hidden (a frozen last frame must not keep looking live)",
      { hasEnded: true },
      false,
    ],
    ["audio + open -> hidden", { isVideo: false, hasError: false }, false],
    [
      "audio while shell locked -> hidden",
      { isVideo: false, isShellLocked: true },
      false,
    ],
  ];

  it.each(cases)("%s", (_label, patch, expected) => {
    expect(shouldShowVideoHost({ ...shown, ...patch })).toBe(expected);
  });

  it("video -> video (nothing else changed) stays shown: no hide/show churn", () => {
    expect(shouldShowVideoHost(shown)).toBe(shouldShowVideoHost({ ...shown }));
  });

  // D2b contract change: the Media Information dialog is a React overlay ABOVE
  // the video area (z-[10000]) and the DComp video composites BELOW the
  // webview, so the host now KEEPS rendering while it is open. The old
  // `!input.isMediaInfoOpen` term (native-child era: CSS could not cover a
  // native child) is removed from `VideoHostVisibilityInput` entirely — there
  // is no dialog term left to hide the video, and this pins that.
  it("stays shown for a healthy video: no media-info term exists to hide it", () => {
    expect(shouldShowVideoHost(shown)).toBe(true);
  });

  // Fullscreen is a REFINEMENT of the overlay, not a second surface: it never
  // adds a visibility term. Entering it must not change what shouldShowVideoHost
  // decides — the overlay being open is already the requirement.
  it("fullscreen does not change the rule: overlay open is still the only gate", () => {
    expect(shouldShowVideoHost(shown)).toBe(true);
    expect(shouldShowVideoHost({ ...shown, isOpen: false })).toBe(false);
  });
});

describe("acquire ordering primitive", () => {
  // The memo is module scope by design (one host per session), so each case
  // re-imports the module to start from a cold memo instead of inheriting the
  // previous test's handle.
  async function freshModule(): Promise<typeof import("./videoHost")> {
    vi.resetModules();
    return await import("./videoHost");
  }

  beforeEach(() => {
    tauriMocks.invoke.mockResolvedValue(1);
  });

  it("is memoized: concurrent callers share ONE invoke", async () => {
    const mod = await freshModule();
    const [a, b] = await Promise.all([
      mod.ensureVideoHostAcquired(),
      mod.ensureVideoHostAcquired(),
    ]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(calls(mod.VIDEO_HOST_COMMANDS.acquire)).toHaveLength(1);
  });

  it("resolves 0 and retries later when the host is unavailable", async () => {
    const mod = await freshModule();
    tauriMocks.invoke.mockResolvedValueOnce(0);
    expect(await mod.ensureVideoHostAcquired()).toBe(0);
    expect(await mod.ensureVideoHostAcquired()).toBe(1);
    expect(calls(mod.VIDEO_HOST_COMMANDS.acquire)).toHaveLength(2);
  });

  it("a rejected acquire degrades to 0 (never throws into playback)", async () => {
    const mod = await freshModule();
    tauriMocks.invoke.mockRejectedValueOnce(new Error("no window"));
    expect(await mod.ensureVideoHostAcquired()).toBe(0);
  });
});

describe("set_rect / set_visible payloads", () => {
  it("sends flat x/y/w/h physical px and a bare visible flag", () => {
    setVideoHostRect({ x: 150, y: 375, w: 1200, h: 675 });
    setVideoHostVisible(true);

    expect(calls(VIDEO_HOST_COMMANDS.setRect)).toEqual([
      { x: 150, y: 375, w: 1200, h: 675 },
    ]);
    expect(calls(VIDEO_HOST_COMMANDS.setVisible)).toEqual([{ visible: true }]);
  });
});

describe("S4 native slide commands", () => {
  it("start sends one payload, enters pending, resolves handled -> native", async () => {
    tauriMocks.invoke.mockResolvedValueOnce(true);
    const promise = startVideoHostSlide({
      direction: "open",
      fromDip: 768,
      toDip: 0,
      durationMs: 280,
      beginTimeEpochMs: 1_700_000_000_000,
    });
    expect(getVideoHostSlideMode()).toBe("pending");
    expect(calls(VIDEO_HOST_COMMANDS.slideStart)).toEqual([
      {
        direction: "open",
        fromDip: 768,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      },
    ]);
    expect(await promise).toBe(true);
    expect(getVideoHostSlideMode()).toBe("native");
  });

  it("start resolves false for windowed fallback or IPC failure", async () => {
    tauriMocks.invoke.mockResolvedValueOnce(false);
    expect(
      await startVideoHostSlide({
        direction: "close",
        fromDip: 0,
        toDip: 768,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(getVideoHostSlideMode()).toBe("fallback");

    resetVideoHostSlideState();
    tauriMocks.invoke.mockRejectedValueOnce(new Error("no host"));
    expect(
      await startVideoHostSlide({
        direction: "open",
        fromDip: 768,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(getVideoHostSlideMode()).toBe("fallback");
  });

  it("a newer start invalidates an older pending resolution (rapid toggle)", async () => {
    let resolveFirst: (value: boolean) => void = () => {};
    let resolveSecond: (value: boolean) => void = () => {};
    tauriMocks.invoke
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          resolveSecond = resolve;
        }),
      );

    const first = startVideoHostSlide({
      direction: "open",
      fromDip: 768,
      toDip: 0,
      durationMs: 280,
      beginTimeEpochMs: 1_700_000_000_000,
    });
    const second = startVideoHostSlide({
      direction: "close",
      fromDip: 300,
      toDip: 768,
      durationMs: 280,
      beginTimeEpochMs: 1_700_000_000_000,
    });
    resolveSecond(true);
    expect(await second).toBe(true);
    expect(getVideoHostSlideMode()).toBe("native");
    // The stale first answer must not flip the mode after the newer start won.
    resolveFirst(false);
    expect(await first).toBe(false);
    expect(getVideoHostSlideMode()).toBe("native");
  });

  it("finish returns to idle synchronously and sends slide_end only when handled", async () => {
    tauriMocks.invoke.mockResolvedValueOnce(undefined);
    finishVideoHostSlide(768, Promise.resolve(true));
    expect(getVideoHostSlideMode()).toBe("idle");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([{ offsetDip: 768 }]);

    tauriMocks.invoke.mockClear();
    finishVideoHostSlide(0, false);
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([]);

    finishVideoHostSlide(0, Promise.resolve(false));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([]);
  });

  it("finish snaps SYNCHRONOUSLY for a boolean true or an already-resolved start handle", async () => {
    tauriMocks.invoke.mockClear();
    finishVideoHostSlide(768, true);
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([{ offsetDip: 768 }]);
    expect(consumeVideoHostSettleResend()).toBe(true);
    expect(consumeVideoHostSettleResend()).toBe(false);

    tauriMocks.invoke.mockClear();
    finishVideoHostSlide(0, false);
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([]);
    expect(consumeVideoHostSettleResend()).toBe(false);

    // A start handle that already resolved true snaps on the synchronous
    // finish call (no extra microtask): its WeakMap entry carries the answer.
    tauriMocks.invoke.mockClear();
    tauriMocks.invoke.mockResolvedValueOnce(true);
    const handle = startVideoHostSlide({
      direction: "open",
      fromDip: 768,
      toDip: 0,
      durationMs: 280,
      beginTimeEpochMs: 1_700_000_000_000,
    });
    expect(await handle).toBe(true);
    tauriMocks.invoke.mockClear();
    finishVideoHostSlide(0, handle);
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([{ offsetDip: 0 }]);
    expect(consumeVideoHostSettleResend()).toBe(true);
  });

  it("a still-pending start handle snaps only when it resolves true, and never when false", async () => {
    let resolveTrue: (value: boolean) => void = () => {};
    tauriMocks.invoke.mockClear();
    const pending = new Promise<boolean>((resolve) => {
      resolveTrue = resolve;
    });
    finishVideoHostSlide(768, pending);
    expect(getVideoHostSlideMode()).toBe("idle");
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([]);
    expect(consumeVideoHostSettleResend()).toBe(false);

    resolveTrue(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([{ offsetDip: 768 }]);
    expect(consumeVideoHostSettleResend()).toBe(true);

    tauriMocks.invoke.mockClear();
    let resolveFalse: (value: boolean) => void = () => {};
    const pendingFalse = new Promise<boolean>((resolve) => {
      resolveFalse = resolve;
    });
    finishVideoHostSlide(0, pendingFalse);
    resolveFalse(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([]);
    expect(consumeVideoHostSettleResend()).toBe(false);
  });

  it("snap (reduced motion / no WAAPI) leaves idle and sends slide_end", async () => {
    snapVideoHostSlide(768);
    expect(getVideoHostSlideMode()).toBe("idle");
    await Promise.resolve();
    expect(calls(VIDEO_HOST_COMMANDS.slideEnd)).toEqual([{ offsetDip: 768 }]);
  });
});

/** Extract the IPC payload keys of a `#[tauri::command]` from Rust source:
 *  Tauri's default `rename_all = "camelCase"` exposes each non-injected
 *  parameter under its camelCase name, so the JS invoke payload must use the
 *  exact same keys (a mismatch is silently rejected at runtime). */
function rustCommandPayloadKeys(source: string, fnName: string): string[] {
  const marker = `pub fn ${fnName}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Rust command ${fnName} not found`);
  const open = start + marker.length - 1;
  let depth = 0;
  let end = -1;
  for (let index = open; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) throw new Error(`unterminated signature for ${fnName}`);
  const params = source.slice(open + 1, end);
  const parts: string[] = [];
  let current = "";
  let nested = 0;
  for (const ch of params) {
    if ("<([{".includes(ch)) nested += 1;
    else if (">)]}".includes(ch)) nested -= 1;
    if (ch === "," && nested === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  const injected =
    /\b(?:tauri::)?(?:AppHandle|WebviewWindow|Window|State|CommandScope)\b/;
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const colon = part.indexOf(":");
      if (colon < 0) throw new Error(`cannot parse Rust param: ${part}`);
      return {
        name: part.slice(0, colon).trim(),
        type: part.slice(colon + 1).trim(),
      };
    })
    .filter(({ type }) => !injected.test(type))
    .map(({ name }) =>
      name.replace(/_+([a-z0-9])/g, (_match, ch: string) => ch.toUpperCase()),
    )
    .sort();
}

describe("IPC contract: videoHost payload keys match Rust Tauri command params", () => {
  const compositionHostSource = readFileSync(
    new URL("../../src-tauri/src/composition_host.rs", import.meta.url),
    "utf8",
  );
  const videoHostSource = readFileSync(
    new URL("../../src-tauri/src/video_host.rs", import.meta.url),
    "utf8",
  );

  it("video_host_slide_start sends exactly the camelCase keys from the Rust params", async () => {
    tauriMocks.invoke.mockResolvedValueOnce(true);
    await startVideoHostSlide({
      direction: "open",
      fromDip: 768,
      toDip: 0,
      durationMs: 280,
      beginTimeEpochMs: 1_700_000_000_000,
    });
    expect(VIDEO_HOST_COMMANDS.slideStart).toBe("video_host_slide_start");
    const sent = calls(VIDEO_HOST_COMMANDS.slideStart);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0] ?? {}).sort()).toEqual(
      rustCommandPayloadKeys(compositionHostSource, "video_host_slide_start"),
    );
  });

  it("video_host_slide_end sends exactly the camelCase key from the Rust params", () => {
    tauriMocks.invoke.mockClear();
    finishVideoHostSlide(768, true);
    expect(VIDEO_HOST_COMMANDS.slideEnd).toBe("video_host_slide_end");
    const sent = calls(VIDEO_HOST_COMMANDS.slideEnd);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0] ?? {}).sort()).toEqual(
      rustCommandPayloadKeys(compositionHostSource, "video_host_slide_end"),
    );
  });

  it("set_rect and set_visible payload keys match their Rust command params", () => {
    tauriMocks.invoke.mockClear();
    setVideoHostRect({ x: 1, y: 2, w: 3, h: 4 });
    const rect = calls(VIDEO_HOST_COMMANDS.setRect);
    expect(rect).toHaveLength(1);
    expect(Object.keys(rect[0] ?? {}).sort()).toEqual(
      rustCommandPayloadKeys(videoHostSource, "video_host_set_rect"),
    );

    tauriMocks.invoke.mockClear();
    setVideoHostVisible(true);
    const visible = calls(VIDEO_HOST_COMMANDS.setVisible);
    expect(visible).toHaveLength(1);
    expect(Object.keys(visible[0] ?? {}).sort()).toEqual(
      rustCommandPayloadKeys(videoHostSource, "video_host_set_visible"),
    );
  });
});
