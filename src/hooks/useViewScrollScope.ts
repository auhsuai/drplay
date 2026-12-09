import { useAuthStore } from "../store/authStore";
import { viewScrollScope } from "../store/driveStore";
import { getCurrentUserEmail } from "../utils/storageKeys";

/**
 * Identity of the signed-in account, as used by every tab-switch scroll record
 * (driveStore's myDriveScopeKey / viewScrollScope).
 *
 * The account belongs in the key on purpose: logout → login of ANOTHER account
 * reuses the same folder ids and the same view ids, so a record keyed without
 * it would let account B resume at account A's position. The auth store is the
 * live source; localStorage is the pre-hydration fallback — the same pair
 * useDriveExplorer/useDriveListing/useSearchWorker/useMyDriveScope use, so all
 * of them agree on whose view is on screen.
 */
export function useAccountScopeKey(): string {
  const storeEmail = useAuthStore((state) => state.userProfile?.email ?? "");
  return storeEmail !== "" ? storeEmail : getCurrentUserEmail();
}

/**
 * Identity of one scrollable tab view for the tab-switch restore record
 * (driveStore's ViewScrollState): account + view id.
 *
 * @param viewId Stable view id (VIEW_SCROLL_IDS.*, or `playlist:<id>`), so a
 *   playlist gets its own record and can never inherit another one's offset.
 * @returns A stable string identifying this view for this account.
 */
export function useViewScrollScope(viewId: string): string {
  return viewScrollScope(viewId, useAccountScopeKey());
}
