import type { MediaListChainId } from "../../utils/audioQuery";

/** Chains that could not finish the pass (their cursors stay resumable). */
export interface SyncFailure {
  failedChains: Set<MediaListChainId>;
  /** Drive admitted the listing was partial: the pass must not look complete. */
  incompleteSearch: boolean;
}
