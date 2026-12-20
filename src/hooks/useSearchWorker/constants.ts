import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";

export const DEBOUNCE_MS = 150;
// Trailing window for index invalidation AND for re-running the active query:
// a burst of writes collapses into one invalidate + one refresh.
export const INVALIDATE_THROTTLE_MS = 300;
// Identity separator: NUL never occurs in a query/folder/email, so joining
// the identity parts stays unambiguous.
export const IDENTITY_SEPARATOR = "\u0000";
// Event names come from proSyncManager so the main->UI protocol never drifts
// from the strings the manager dispatches.
export const PRO_SYNC_PROGRESS_EVENT = SYNC_EVENT_NAMES.progress;
export const PRO_SYNC_COMPLETE_EVENT = SYNC_EVENT_NAMES.complete;
export const PRO_SYNC_ERROR_EVENT = SYNC_EVENT_NAMES.error;
export const ERROR_SOURCE = "useSearchWorker";

export const WORKER_CRASHED_MESSAGE = "worker-crashed";
