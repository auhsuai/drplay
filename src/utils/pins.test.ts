// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";

// In-memory stub for the Dexie `db` module, isolated per test.
// Mirrors the subset of the real `db.pins` API used by pins.ts:
//   get([email,id]), put(row), delete([email,id]),
//   where('userEmail').equals(email).toArray(), transaction()
type PinRow = {
  id: string;
  userEmail: string;
  createdAt?: number;
  updatedAt?: number;
  deleted?: boolean;
};

// The real table uses the compound PK [userEmail+id] (schema v16), so the stub
// keys rows by the same pair. NUL joins the parts collision-free (neither
// emails nor file ids contain NUL).
type PinKey = [string, string];
const keyOf = (userEmail: string, id: string) => `${userEmail}\u0000${id}`;

class InMemoryPins {
  private rows = new Map<string, PinRow>();

  get(id: PinKey): PinRow | undefined {
    return this.rows.get(keyOf(id[0], id[1]));
  }

  put(row: PinRow): void {
    this.rows.set(keyOf(row.userEmail, row.id), row);
  }

  delete(id: PinKey): void {
    this.rows.delete(keyOf(id[0], id[1]));
  }

  // Minimal Dexie transaction shim: executes the scope function directly.
  // IndexedDB-level serialization is not emulated — the real `db.transaction`
  // call is asserted separately via the spy test below.
  async transaction<T>(
    _mode: string,
    _tables: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    return fn();
  }

  where(field: "userEmail") {
    const rows = this.rows;
    return {
      equals: (value: string) => ({
        toArray(): PinRow[] {
          return [...rows.values()].filter((r: PinRow) => r[field] === value);
        },
      }),
    };
  }

  clear() {
    this.rows.clear();
  }
}

const store = new InMemoryPins();

const { showErrorToastMock } = vi.hoisted(() => ({
  showErrorToastMock: vi.fn(),
}));

vi.mock("../i18n", () => ({
  default: { t: (key: string) => key },
}));
vi.mock("./simpleToast", () => ({
  showErrorToast: showErrorToastMock,
}));

vi.mock("../db/db", () => {
  const pinsTable = {
    get: (id: PinKey) => store.get(id),
    put: (row: PinRow) => {
      store.put(row);
    },
    delete: (id: PinKey) => {
      store.delete(id);
    },
    where: (field: "userEmail") => store.where(field),
  };
  return {
    db: {
      // Dexie's transaction() is a method on the db instance, not the table.
      transaction: (
        mode: string,
        tables: unknown,
        fn: () => Promise<unknown>,
      ) => store.transaction(mode, tables, fn),
      pins: pinsTable,
    },
  };
});

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

import {
  getPinnedIds,
  pinItem,
  unpinItem,
  isPinned,
  togglePin,
  PINS_UPDATED_EVENT,
} from "./pins";
import { db } from "../db/db";
import { captureError } from "./errorLog";

const EMAIL_A = "a@example.com";
const EMAIL_B = "b@example.com";

function setUser(email: string | null) {
  if (email) localStorage.setItem("drplay_current_user_email", email);
  else localStorage.removeItem("drplay_current_user_email");
}

beforeEach(() => {
  store.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("pins (Dexie-backed)", () => {
  it("pinItem wraps the read-modify-write in a readwrite transaction and puts the row", async () => {
    setUser(EMAIL_A);
    const txnSpy = vi.spyOn(store, "transaction");
    const putSpy = vi.spyOn(store, "put");

    const result = await pinItem("1");

    expect(result).toBe(true);
    expect(txnSpy).toHaveBeenCalledTimes(1);
    const firstCall = txnSpy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected txn call");
    expect(firstCall[0]).toBe("rw");
    expect(firstCall[1]).toBe(db.pins);

    expect(putSpy).toHaveBeenCalledTimes(1);
    const putCall = putSpy.mock.calls[0];
    if (putCall === undefined) throw new Error("expected put call");
    const putArg = putCall[0];
    expect(putArg.id).toBe("1");
    expect(putArg.userEmail).toBe(EMAIL_A);
    expect(putArg.createdAt).toEqual(expect.any(Number));
    expect(putArg.updatedAt).toEqual(expect.any(Number));
    expect(putArg.deleted).toBeUndefined();

    txnSpy.mockRestore();
    putSpy.mockRestore();
  });

  it("pinItem is idempotent: an already-live row is not put again", async () => {
    setUser(EMAIL_A);
    await pinItem("1");

    const putSpy = vi.spyOn(store, "put");
    const result = await pinItem("1");

    expect(result).toBe(true);
    expect(putSpy).not.toHaveBeenCalled();
    putSpy.mockRestore();
  });

  it("getPinnedIds is per-account and hides tombstones", async () => {
    setUser(EMAIL_A);
    await pinItem("a1");
    await pinItem("shared");

    setUser(EMAIL_B);
    await pinItem("b1");
    await pinItem("shared");
    // Simulate a sync tombstone belonging to B.
    store.put({
      id: "gone",
      userEmail: EMAIL_B,
      createdAt: 1,
      updatedAt: 2,
      deleted: true,
    });

    expect((await getPinnedIds()).sort()).toEqual(["b1", "shared"]);

    setUser(EMAIL_A);
    expect((await getPinnedIds()).sort()).toEqual(["a1", "shared"]);
  });

  it("isPinned is per-account and reads a tombstone as not pinned", async () => {
    setUser(EMAIL_A);
    await pinItem("1");
    expect(await isPinned("1")).toBe(true);

    setUser(EMAIL_B);
    expect(await isPinned("1")).toBe(false);
    await pinItem("1");
    localStorage.setItem("drplay_sync_enabled", "true");
    await unpinItem("1");
    expect(store.get([EMAIL_B, "1"])?.deleted).toBe(true);
    expect(await isPinned("1")).toBe(false);
  });

  it("unpinItem deletes the row and dispatches the update event", async () => {
    setUser(EMAIL_A);
    const handler = vi.fn();
    window.addEventListener(PINS_UPDATED_EVENT, handler);

    const pinResult = await pinItem("1");
    const unpinResult = await unpinItem("1");

    expect(pinResult).toBe(true);
    expect(unpinResult).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(await getPinnedIds()).toEqual([]);
    expect(store.get([EMAIL_A, "1"])).toBeUndefined();

    window.removeEventListener(PINS_UPDATED_EVENT, handler);
  });

  it("pinItem shows the localized toast key when the write fails and returns false", async () => {
    setUser(EMAIL_A);
    const txnSpy = vi
      .spyOn(store, "transaction")
      .mockRejectedValueOnce(new Error("boom"));

    const result = await pinItem("1");

    expect(result).toBe(false);
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith("pin_failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("error");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("pin-failed");
    // Never leak the account email or id into the error log.
    expect(firstCall[0].message).not.toContain(EMAIL_A);
    txnSpy.mockRestore();
  });

  it("unpinItem shows the localized toast key when the delete fails and returns false", async () => {
    setUser(EMAIL_A);
    const deleteSpy = vi
      .spyOn(db.pins, "delete")
      .mockRejectedValueOnce(new Error("boom"));

    const result = await unpinItem("1");

    expect(result).toBe(false);
    expect(showErrorToastMock).toHaveBeenCalledTimes(1);
    expect(showErrorToastMock).toHaveBeenCalledWith("unpin_failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("error");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("unpin-failed");
    expect(firstCall[0].message).not.toContain(EMAIL_A);
    deleteSpy.mockRestore();
  });

  it("getPinnedIds returns [] and logs via captureError when the IDB read fails", async () => {
    setUser(EMAIL_A);
    const whereSpy = vi.spyOn(store, "where").mockImplementationOnce(() => {
      throw new Error("boom");
    });

    const result = await getPinnedIds();

    expect(result).toEqual([]);
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("error");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("get-failed");
    expect(firstCall[0].message).not.toContain(EMAIL_A);
    whereSpy.mockRestore();
  });

  it("isPinned returns false and logs via captureError when the IDB read fails", async () => {
    setUser(EMAIL_A);
    const getSpy = vi
      .spyOn(store, "get")
      .mockRejectedValueOnce(new Error("boom"));

    const result = await isPinned("missing");

    expect(result).toBe(false);
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("warn");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("is-pinned-failed");
    expect(firstCall[0].message).not.toContain(EMAIL_A);
    getSpy.mockRestore();
  });

  it("togglePin flips the pin state and returns success", async () => {
    setUser(EMAIL_A);

    expect(await togglePin("1")).toBe(true);
    expect(await isPinned("1")).toBe(true);

    expect(await togglePin("1")).toBe(true);
    expect(await isPinned("1")).toBe(false);
  });
});

// Sync gate: mirrors favorites — with sync ON an unpin must leave a TOMBSTONE
// so the removal can reach other devices; with sync OFF the row is deleted.
describe("pins with sync enabled (tombstones)", () => {
  it("unpinItem leaves a tombstone the reads hide", async () => {
    setUser(EMAIL_A);
    await pinItem("1");
    const before = Date.now();
    localStorage.setItem("drplay_sync_enabled", "true");

    const result = await unpinItem("1");

    expect(result).toBe(true);
    const row = store.get([EMAIL_A, "1"]);
    expect(row).toBeDefined();
    expect(row?.deleted).toBe(true);
    expect(row?.createdAt).toEqual(expect.any(Number));
    expect(row?.updatedAt).toEqual(expect.any(Number));
    expect(row?.updatedAt).toBeGreaterThanOrEqual(before);
    expect(await getPinnedIds()).toEqual([]);
    expect(await isPinned("1")).toBe(false);
  });

  it("pinItem resurrects a tombstoned pin cleanly", async () => {
    setUser(EMAIL_A);
    await pinItem("1");
    localStorage.setItem("drplay_sync_enabled", "true");
    await unpinItem("1");
    expect(store.get([EMAIL_A, "1"])?.deleted).toBe(true);

    const result = await pinItem("1");

    expect(result).toBe(true);
    const row = store.get([EMAIL_A, "1"]);
    expect(row?.deleted).toBeUndefined();
    expect((await getPinnedIds()).map((id) => id)).toEqual(["1"]);
    expect(await isPinned("1")).toBe(true);
  });

  it("unpinItem still deletes the row when sync is OFF", async () => {
    setUser(EMAIL_A);
    await pinItem("1");
    localStorage.removeItem("drplay_sync_enabled");

    await unpinItem("1");

    expect(store.get([EMAIL_A, "1"])).toBeUndefined();
    expect(await getPinnedIds()).toEqual([]);
  });
});

describe("pins sentinel and invalid-id guards", () => {
  it("getPinnedIds returns [] and warns without touching the DB when email is the sentinel", async () => {
    const whereSpy = vi.spyOn(store, "where");

    const result = await getPinnedIds();

    expect(result).toEqual([]);
    expect(whereSpy).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("warn");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("get-skipped-no-email");
    whereSpy.mockRestore();
  });

  it("isPinned returns false without touching the DB or logging when email is the sentinel", async () => {
    setUser("default");
    const getSpy = vi.spyOn(store, "get");

    const result = await isPinned("1");

    expect(result).toBe(false);
    expect(getSpy).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
    getSpy.mockRestore();
  });

  it("pinItem drops the write, warns, shows pin_failed toast when no real email", async () => {
    const putSpy = vi.spyOn(store, "put");

    const result = await pinItem("1");

    expect(result).toBe(false);
    expect(putSpy).not.toHaveBeenCalled();
    expect(showErrorToastMock).toHaveBeenCalledWith("pin_failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("warn");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("pin-skipped-no-email");
    putSpy.mockRestore();
  });

  it("unpinItem drops the delete, warns, shows unpin_failed toast when no real email", async () => {
    const deleteSpy = vi.spyOn(store, "delete");

    const result = await unpinItem("1");

    expect(result).toBe(false);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(showErrorToastMock).toHaveBeenCalledWith("unpin_failed");
    expect(captureError).toHaveBeenCalledTimes(1);
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].level).toBe("warn");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("unpin-skipped-no-email");
    deleteSpy.mockRestore();
  });

  it("pinItem rejects an empty/blank id without writing to the DB", async () => {
    setUser(EMAIL_A);
    const putSpy = vi.spyOn(store, "put");

    expect(await pinItem("")).toBe(false);
    expect(await pinItem("   ")).toBe(false);

    expect(putSpy).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalled();
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].source).toBe("pins");
    expect(firstCall[0].message).toContain("pin-skipped-invalid-id");
    putSpy.mockRestore();
  });

  it("unpinItem rejects an empty id without touching the DB", async () => {
    setUser(EMAIL_A);
    const deleteSpy = vi.spyOn(store, "delete");

    expect(await unpinItem("")).toBe(false);

    expect(deleteSpy).not.toHaveBeenCalled();
    const firstCall = vi.mocked(captureError).mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    expect(firstCall[0].message).toContain("unpin-skipped-invalid-id");
    deleteSpy.mockRestore();
  });

  it("isPinned rejects an empty id without reading the DB", async () => {
    setUser(EMAIL_A);
    const getSpy = vi.spyOn(store, "get");

    expect(await isPinned("")).toBe(false);

    expect(getSpy).not.toHaveBeenCalled();
    getSpy.mockRestore();
  });
});
