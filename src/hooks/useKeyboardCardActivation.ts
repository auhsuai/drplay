import { useSyncExternalStore } from "react";
import {
  isKeyboardCardNavigationEnabled,
  subscribeKeyboardCardNavigation,
} from "../utils/keyboardCardNavigationSetting";

/**
 * Live read of the Tab/Enter card/list navigation preference. Storage is the
 * single source of truth; same-window and cross-window writes re-render every
 * mounted consumer so toggling in Settings applies without a reload.
 */
export function useKeyboardCardActivationEnabled(): boolean {
  return useSyncExternalStore(
    subscribeKeyboardCardNavigation,
    isKeyboardCardNavigationEnabled,
    () => true,
  );
}
