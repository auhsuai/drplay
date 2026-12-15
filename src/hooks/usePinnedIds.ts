import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, type PinTableRow } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "../utils/storageKeys";

const EMPTY_PINNED_IDS: ReadonlySet<string> = new Set<string>();

/**
 * Live set of pinned Drive item ids for the signed-in account.
 *
 * Reads `db.pins` once for the whole list (call this at list level, never per
 * card). `useLiveQuery` observes the table so pin/unpin and sync/import writes
 * re-render automatically; no extra event listeners or mirrored state.
 */
export function usePinnedIds(): ReadonlySet<string> {
  // Reactive owner, same source as useDriveListing/useDriveExplorer: the auth
  // store is live, localStorage is only the pre-hydration fallback.
  const storeEmail = useAuthStore((s) => s.userProfile?.email ?? "");
  const candidate = storeEmail !== "" ? storeEmail : getCurrentUserEmail();
  const accountEmail =
    candidate !== "" && candidate !== DEFAULT_USER_EMAIL ? candidate : null;

  const result = useLiveQuery(
    async (): Promise<{ email: string | null; rows: PinTableRow[] }> => {
      if (accountEmail === null) return { email: null, rows: [] };
      const rows = await db.pins
        .where("userEmail")
        .equals(accountEmail)
        .toArray();
      return { email: accountEmail, rows };
    },
    // Primitive dependency: re-runs on account switch.
    [accountEmail],
  );

  return useMemo(() => {
    // `useLiveQuery` keeps the previous result in a ref across dep changes;
    // the email tag stops the old account's pins painting for a frame.
    if (
      accountEmail === null ||
      result === undefined ||
      result.email !== accountEmail
    ) {
      return EMPTY_PINNED_IDS;
    }
    const set = new Set<string>();
    for (const row of result.rows) {
      if (row.deleted !== true) set.add(row.id);
    }
    // Share the frozen empty set so "no pins" keeps a stable identity.
    return set.size === 0 ? EMPTY_PINNED_IDS : set;
  }, [accountEmail, result]);
}
