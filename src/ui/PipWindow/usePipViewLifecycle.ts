/**
 * Re-export barrel for the PiP view lifecycle hooks. The implementation lives
 * in `./usePipChromeAutoHide`, `./usePipWindowBridge`, `./usePipAspectLock`,
 * `./pipSkipKeys` and `./pipWireCompare`; add code there, not here.
 */
export {
  setPipSkipPromptPresent,
  shouldPassPipSkipEnterKey,
} from "./pipSkipKeys";
export {
  type PipChromeAutoHide,
  usePipChromeAutoHide,
} from "./usePipChromeAutoHide";
export { type PipWindowBridge, usePipWindowBridge } from "./usePipWindowBridge";
export type { PipViewState } from "./pipWireCompare";
export { type PipAspectLockInput, usePipAspectLock } from "./usePipAspectLock";
