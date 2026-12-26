import { useEffect } from "react";
import {
  applyKeyboardNavigationModeToDocument,
  installKeyboardNavigationGlobalGuard,
  isKeyboardCardNavigationEnabled,
  subscribeKeyboardCardNavigation,
} from "../utils/keyboardCardNavigationSetting";

/**
 * Mounted once at the app root. Keeps the document attribute (CSS focus-ring
 * kill switch) in sync with persisted/live/storage setting changes and owns
 * the single global Tab/Enter/Space keydown guard for the window's lifetime.
 */
export function useKeyboardNavigationGlobalMode(): void {
  useEffect(() => {
    const sync = (): void => {
      applyKeyboardNavigationModeToDocument(isKeyboardCardNavigationEnabled());
    };
    sync();
    const disposeSubscription = subscribeKeyboardCardNavigation(sync);
    const disposeGuard = installKeyboardNavigationGlobalGuard();
    return () => {
      disposeGuard();
      disposeSubscription();
      applyKeyboardNavigationModeToDocument(true);
    };
  }, []);
}
