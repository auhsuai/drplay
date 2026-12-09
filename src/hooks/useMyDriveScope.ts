import { useAuthStore } from "../store/authStore";
import { myDriveScopeKey } from "../store/driveStore";
import { getCurrentUserEmail } from "../utils/storageKeys";

/**
 * Identity of the My Drive listing currently on screen, used as the scope of
 * the tab-switch restore record (see driveStore's DriveScrollState).
 *
 * The account is part of the key on purpose: logout → login of ANOTHER account
 * reuses the same folder ids (the Drive root is literally "root"), so a record
 * keyed by folder alone would let account B resume at account A's position.
 * The auth store is the live source; localStorage is the pre-hydration
 * fallback — the same pair useDriveExplorer/useDriveListing/useSearchWorker
 * already use, so all four agree on whose rows are on screen.
 *
 * @param folderId The folder open in the explorer (currentFolderId).
 * @returns A stable string identifying this view (account + folder).
 */
export function useMyDriveScope(folderId: string): string {
  const storeEmail = useAuthStore((state) => state.userProfile?.email ?? "");
  const accountEmail = storeEmail !== "" ? storeEmail : getCurrentUserEmail();
  return myDriveScopeKey(accountEmail, folderId);
}
