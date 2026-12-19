// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";

const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT = "telegram:42";

interface ScanCall {
  options: {
    accountId: string;
    peerId: string;
    signal?: AbortSignal;
    shouldPause?: () => boolean;
    onProgress?: (progress: Record<string, unknown>) => void;
  };
  resolve: (result: "done" | "aborted") => void;
  reject: (err: unknown) => void;
}

const scannerMock = vi.hoisted(() => ({
  calls: [] as ScanCall[],
}));

vi.mock("../utils/telegramScanner", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/telegramScanner")>();
  return {
    ...actual,
    scanTelegramChannel: vi.fn(
      (options: ScanCall["options"]): Promise<"done" | "aborted"> => {
        return new Promise<"done" | "aborted">((resolve, reject) => {
          scannerMock.calls.push({ options, resolve, reject });
        });
      },
    ),
  };
});

import { useTelegramRootScan } from "./useTelegramRootScan";

function setRoots() {
  act(() => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: ROOT_ID,
          name: "Channel Music",
          source: "telegram",
          telegramPeerId: PEER_ID,
        },
      ],
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useTelegramRootScan lifecycle", () => {
  beforeEach(() => {
    scannerMock.calls.length = 0;
    setRoots();
  });

  afterEach(() => {
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("starts one scan for a Telegram root without overriding the scanner pause policy", () => {
    const view = renderHook(() => useTelegramRootScan(ROOT_ID));

    expect(view.result.current.isTelegramRoot).toBe(true);
    expect(view.result.current.peerId).toBe(PEER_ID);
    expect(view.result.current.phase).toBe("scanning");
    expect(scannerMock.calls).toHaveLength(1);
    const call = scannerMock.calls[0];
    expect(call?.options.accountId).toBe(ACCOUNT);
    expect(call?.options.peerId).toBe(PEER_ID);
    expect(call?.options.shouldPause).toBeUndefined();
    expect(call?.options.signal).toBeInstanceOf(AbortSignal);
    view.unmount();
  });

  it("maps progress events (scanning/waiting/paused/error) and retry starts a fresh scan", async () => {
    const view = renderHook(() => useTelegramRootScan(ROOT_ID));
    const call = scannerMock.calls[0];
    if (!call) throw new Error("expected scan start");

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "scanning",
        indexedCount: 5,
        mode: "initial",
      });
    });
    expect(view.result.current.phase).toBe("scanning");
    expect(view.result.current.indexedCount).toBe(5);

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "waiting",
        indexedCount: 5,
        waitSeconds: 7,
        mode: "initial",
      });
    });
    expect(view.result.current.phase).toBe("waiting");
    expect(view.result.current.waitSeconds).toBe(7);

    act(() => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "paused",
        indexedCount: 5,
        mode: "initial",
      });
    });
    expect(view.result.current.phase).toBe("paused");

    await act(async () => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "error",
        indexedCount: 5,
        errorCode: "network",
        mode: "initial",
      });
      call.reject(new Error("network"));
      await Promise.resolve();
    });
    expect(view.result.current.phase).toBe("error");
    expect(view.result.current.errorCode).toBe("network");

    act(() => {
      view.result.current.retry();
    });
    expect(scannerMock.calls).toHaveLength(2);
    expect(view.result.current.phase).toBe("scanning");
    expect(view.result.current.errorCode).toBeUndefined();
    view.unmount();
  });

  it("marks the scan done when the scanner finishes", async () => {
    const view = renderHook(() => useTelegramRootScan(ROOT_ID));
    const call = scannerMock.calls[0];
    if (!call) throw new Error("expected scan start");
    await act(async () => {
      call.options.onProgress?.({
        peerId: PEER_ID,
        phase: "done",
        indexedCount: 12,
        mode: "incremental",
      });
      call.resolve("done");
      await Promise.resolve();
    });
    expect(view.result.current.phase).toBe("done");
    expect(view.result.current.indexedCount).toBe(12);
    expect(view.result.current.mode).toBe("incremental");
    view.unmount();
  });

  it("aborts the scan on unmount and on root/account change", async () => {
    const view = renderHook(
      ({ folderId }: { folderId: string }) => useTelegramRootScan(folderId),
      { initialProps: { folderId: ROOT_ID } },
    );
    const first = scannerMock.calls[0];
    if (!first) throw new Error("expected scan start");

    view.rerender({ folderId: "google-root" });
    await flushMicrotasks();
    expect(first.options.signal?.aborted).toBe(true);
    expect(scannerMock.calls).toHaveLength(1);

    view.rerender({ folderId: ROOT_ID });
    const second = scannerMock.calls[1];
    if (!second) throw new Error("expected second scan start");
    act(() => {
      useAuthStore.setState({ activeAccountId: "telegram:99" });
    });
    await flushMicrotasks();
    expect(second.options.signal?.aborted).toBe(true);
    expect(scannerMock.calls).toHaveLength(3);
    expect(scannerMock.calls[2]?.options.accountId).toBe("telegram:99");

    view.unmount();
    await flushMicrotasks();
    expect(scannerMock.calls[2]?.options.signal?.aborted).toBe(true);
  });

  it("runs a single scan under React StrictMode double-mount", async () => {
    const view = renderHook(() => useTelegramRootScan(ROOT_ID), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <StrictMode>{children}</StrictMode>
      ),
    });
    await flushMicrotasks();
    expect(scannerMock.calls).toHaveLength(1);
    expect(scannerMock.calls[0]?.options.signal?.aborted).toBe(false);

    view.unmount();
    await flushMicrotasks();
    expect(scannerMock.calls[0]?.options.signal?.aborted).toBe(true);
  });

  it("shares one in-flight scan between two subscribers", async () => {
    const first = renderHook(() => useTelegramRootScan(ROOT_ID));
    const second = renderHook(() => useTelegramRootScan(ROOT_ID));
    expect(scannerMock.calls).toHaveLength(1);

    const call = scannerMock.calls[0];
    act(() => {
      call?.options.onProgress?.({
        peerId: PEER_ID,
        phase: "scanning",
        indexedCount: 3,
        mode: "initial",
      });
    });
    expect(first.result.current.indexedCount).toBe(3);
    expect(second.result.current.indexedCount).toBe(3);

    first.unmount();
    await flushMicrotasks();
    expect(call?.options.signal?.aborted).toBe(false);
    second.unmount();
    await flushMicrotasks();
    expect(call?.options.signal?.aborted).toBe(true);
  });

  it("does not scan for Google roots or a Telegram root without a peer id", () => {
    const google = renderHook(() => useTelegramRootScan("google-root"));
    expect(google.result.current.isTelegramRoot).toBe(false);
    expect(google.result.current.phase).toBeNull();
    google.unmount();

    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "broken", name: "Broken", source: "telegram" }],
      });
    });
    const broken = renderHook(() => useTelegramRootScan("broken"));
    expect(broken.result.current.isTelegramRoot).toBe(true);
    expect(broken.result.current.peerId).toBeNull();
    expect(broken.result.current.phase).toBeNull();
    expect(scannerMock.calls).toHaveLength(0);
    broken.unmount();
  });
});
