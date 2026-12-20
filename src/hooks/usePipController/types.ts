import type { VideoPresentationStatus } from "../../lib/videoHost";
import type { Track } from "../../types";

export interface PipControllerDeps {
  /** `usePlayer().currentTrack` — payload `title`/`hasTrack`, khoá reset `pipStateTrackId`. */
  currentTrack: Track | null;
  /** `usePlayer().isPlaying` — payload + quyết định resume lúc enter. */
  isPlaying: boolean;
  /** `usePlayer().isDownloading` — payload. */
  isDownloading: boolean;
  /** App tính bằng `classifyMediaKind`; hook không tính lại. */
  isVideoActive: boolean;
  /** `usePlayerStore(s => s.errorInfo) !== null` — payload `hasError`. */
  hasError: boolean;
  /** `usePlayer().loadNonce` — khoá reset thứ hai. */
  loadNonce: number;
  /** App truyền `stableHandleTogglePlay` (identity ổn định, đọc handler mới nhất qua ref). */
  onTogglePlay: () => void;
  /** App truyền `stableHandleNextTrack`. */
  onNextTrack: () => void;
  /** App truyền `stableHandlePrevTrack`. */
  onPrevTrack: () => void;
  /** App truyền `setIsNowPlayingOpen`. */
  setIsNowPlayingOpen: (open: boolean) => void;
  /** App truyền `setIsPlayerFullscreen`. */
  setIsPlayerFullscreen: (fullscreen: boolean) => void;
}

export interface PipController {
  /** Mirror state — App truyền cho `NowPlayingOverlay isPipActive`. */
  isPipActive: boolean;
  /** Whether a native presentation pipeline is known to exist (see
   *  `VideoPresentationStatus`). Independent of the owner on purpose. */
  presentationStatus: VideoPresentationStatus;
  /** Enter only, fire-and-forget (guard nội bộ). */
  enterPip: () => void;
  /** Trả về app: restore + focus + mở Now Playing. */
  returnFromPip: () => void;
  /** Hand back + pause, KHÔNG restore cửa sổ chính. */
  closePipToBackground: () => void;
  /** Ctrl+P: một chord hai chiều, quyết định bằng `isPipActiveRef`. */
  togglePip: () => void;
}
