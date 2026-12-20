// @vitest-environment jsdom
import { authState, mockedSyncStateDelete, mockedWipeFileRowsForUser, mockedWipePersistedMetadataCache, mockedWipeUploadSessionsForUser, mockedWipeUploadFolderMapsForUser, mockedDiscardAllUploads, mockedInvoke, mockedListen, mockedInvalidateCurrentSession, mockedRevokeGoogleToken, mockedStopProactiveRefresh, mockedCaptureError, mockedStopProSyncWorker, mockedReadRefreshToken, mockedDeleteRefreshToken } from "./useAuthTestUtils";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./useAuth";
import { ACCESS_TOKEN_KEY, USER_EMAIL_KEY } from "../utils/storageKeys";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockedInvoke.mockImplementation(() => Promise.resolve(undefined));
  mockedListen.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Logout account-boundary teardown (schema v10): db.files rows are keyed
// [userEmail+id], so logout wipes ONLY the logged-out account's mirror, and
// the Drive changes cursor (db.syncState "startPageToken") must never survive
// a logout — otherwise the NEXT account's first sync delta-applies another
// account's change window onto its own mirror.
describe("useAuth logout DB wipes (per-user files + sync cursor)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(USER_EMAIL_KEY);
  });

  it("wipes the logged-out account's file rows AND deletes the sync cursor on logout", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("out@example.com");
    expect(mockedSyncStateDelete).toHaveBeenCalledWith("startPageToken");
  });

  it("deletes the sync cursor EVEN WHEN the files wipe fails (independence) and logout still resolves", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    mockedWipeFileRowsForUser.mockRejectedValueOnce(new Error("idb down"));
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await expect(
      act(async () => {
        await result.current.handleLogout();
      }),
    ).resolves.toBeUndefined();

    // The two teardowns are independent: a failed file wipe must not skip
    // the cursor delete nor abort the rest of logout.
    expect(mockedSyncStateDelete).toHaveBeenCalledWith("startPageToken");
    expect(onLogoutExt).toHaveBeenCalled();
    expect(
      mockedCaptureError.mock.calls.some(([c]) =>
        c.message.includes("Files persisted-wipe failed"),
      ),
    ).toBe(true);
  });

  it("skips the file-row wipe when no real account email was ever known, but STILL deletes the cursor", async () => {
    // beforeEach cleared localStorage — no USER_EMAIL_KEY, so no account is
    // reliably identified and there is nothing owned to wipe.
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedSyncStateDelete).toHaveBeenCalledWith("startPageToken");
  });
});

// P11: the previous account's resumable session URI is a write credential for
// one Drive file, and its jobs are still in the panel/badge, so logout must
// wipe the DB rows AND drop the in-memory queue.
describe("useAuth logout upload teardown (sessions + in-memory queue)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(USER_EMAIL_KEY);
  });

  it("wipes the logged-out account's upload sessions and discards the queue", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeUploadSessionsForUser).toHaveBeenCalledWith(
      "out@example.com",
    );
    expect(mockedDiscardAllUploads).toHaveBeenCalledTimes(1);
  });

  it("wipes the logged-out account's folder maps, once per account (P12d)", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeUploadFolderMapsForUser).toHaveBeenCalledWith(
      "out@example.com",
    );
  });

  it("skips the folder-map wipe when no real account email was known", async () => {
    // No USER_EMAIL_KEY: no account is provably the owner, so a wipe would be
    // deleting state nobody can attribute.
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeUploadFolderMapsForUser).not.toHaveBeenCalled();
  });

  it("discards the queue even when no account email was known (panel must not keep old jobs)", async () => {
    // No USER_EMAIL_KEY: there is no scoped wipe to run, but the in-memory jobs
    // belong to the account that just logged out no matter what.
    const { result } = renderHook(() => useAuth());

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedWipeUploadSessionsForUser).not.toHaveBeenCalled();
    expect(mockedDiscardAllUploads).toHaveBeenCalledTimes(1);
  });

  it("keeps discarding the queue when the sessions wipe fails (independence)", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    mockedWipeUploadSessionsForUser.mockRejectedValueOnce(
      new Error("idb down"),
    );
    const onLogoutExt = vi.fn();
    const { result } = renderHook(() => useAuth(onLogoutExt));

    await expect(
      act(async () => {
        await result.current.handleLogout();
      }),
    ).resolves.toBeUndefined();

    expect(mockedDiscardAllUploads).toHaveBeenCalledTimes(1);
    expect(mockedSyncStateDelete).toHaveBeenCalledWith("startPageToken");
    expect(onLogoutExt).toHaveBeenCalled();
    expect(
      mockedCaptureError.mock.calls.some(([c]) =>
        c.message.includes("Upload sessions wipe failed"),
      ),
    ).toBe(true);
  });
});

// No pre-existing test pins the FULL logout sequence, so the split into
// hooks/auth/logoutCleanup.ts is guarded here: the historical 0->17 order must
// survive the move (login state is cleared at step 6, BEFORE the wipes and the
// revokes; the caller's onLogoutExt is the last step).
describe("useAuth full logout step order (refactor guard)", () => {
  it("runs the teardown steps in the historical order", async () => {
    const calls: string[] = [];
    let lsCleared = false;

    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-123");
    localStorage.setItem(USER_EMAIL_KEY, "out@example.com");
    mockedReadRefreshToken.mockResolvedValue("rt-1");
    mockedInvalidateCurrentSession.mockImplementationOnce(() => {
      calls.push("invalidate");
    });
    mockedStopProSyncWorker.mockImplementationOnce(() => {
      calls.push("stopWorker");
      return Promise.resolve();
    });
    mockedReadRefreshToken.mockImplementationOnce(() => {
      calls.push("readRefresh");
      return Promise.resolve("rt-1");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      if (!lsCleared) {
        lsCleared = true;
        calls.push("lsClear");
      }
    });
    // clearLoginState() clears the token last-nullable first: setAccessToken(null)
    // is the middle setter of the historical trio, so tag on that argument.
    authState.setAccessToken.mockImplementation((token: string | null) => {
      if (token === null) calls.push("stateLogout");
    });
    mockedStopProactiveRefresh.mockImplementationOnce(() => {
      calls.push("stopRefresh");
    });
    const playerStopListener = (): void => {
      calls.push("playerStop");
    };
    window.addEventListener("player-stop", playerStopListener);
    mockedInvoke.mockImplementationOnce(() => {
      calls.push("clearCache");
      return Promise.resolve(undefined);
    });
    mockedWipePersistedMetadataCache.mockImplementationOnce(() => {
      calls.push("wipeMeta");
      return Promise.resolve();
    });
    mockedWipeFileRowsForUser.mockImplementationOnce(() => {
      calls.push("wipeFiles");
      return Promise.resolve();
    });
    mockedWipeUploadSessionsForUser.mockImplementationOnce(() => {
      calls.push("wipeUploads");
      return Promise.resolve();
    });
    mockedDiscardAllUploads.mockImplementationOnce(() => {
      calls.push("discardUploads");
    });
    mockedWipeUploadFolderMapsForUser.mockImplementationOnce(() => {
      calls.push("wipeFolderMaps");
      return Promise.resolve();
    });
    mockedSyncStateDelete.mockImplementationOnce(() => {
      calls.push("cursorDelete");
      return Promise.resolve();
    });
    mockedRevokeGoogleToken.mockImplementation((token: string) => {
      calls.push(token === "tok-123" ? "revokeAccess" : "revokeRefresh");
      return Promise.resolve();
    });
    mockedDeleteRefreshToken.mockImplementationOnce(() => {
      calls.push("deleteKeyring");
      return Promise.resolve();
    });
    const onLogoutExt = vi.fn(() => {
      calls.push("onLogoutExt");
    });

    try {
      const { result } = renderHook(() => useAuth(onLogoutExt));

      await act(async () => {
        await result.current.handleLogout();
      });
    } finally {
      window.removeEventListener("player-stop", playerStopListener);
    }

    expect(calls).toEqual([
      "invalidate",
      "stopWorker",
      "readRefresh",
      "lsClear",
      "stateLogout",
      "stopRefresh",
      "playerStop",
      "clearCache",
      "wipeMeta",
      "wipeFiles",
      "wipeUploads",
      "discardUploads",
      "wipeFolderMaps",
      "cursorDelete",
      "revokeAccess",
      "revokeRefresh",
      "deleteKeyring",
      "onLogoutExt",
    ]);
  });
});
