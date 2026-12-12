import type { AudioController } from "../../../lib/AudioController";
import type { Track } from "../../../types";
import { PlayerTimeLabels } from "../../components/PlayerTimeLabels";

export interface VideoTimeDisplayProps {
  currentTrack: Track;
  audio: AudioController;
  /** Gate the 4/s timeupdate subscription (same contract as SeekBar). */
  active?: boolean;
}

/** The video bar's surface binding for the shared read-out: 14px and the
 *  `video-time-*` test ids the bar's tests rely on. */
export function VideoTimeDisplay({
  currentTrack,
  audio,
  active = true,
}: VideoTimeDisplayProps) {
  return (
    <PlayerTimeLabels
      currentTrack={currentTrack}
      audio={audio}
      active={active}
      sizeClassName="text-[14px]"
      testIdPrefix="video-time"
    />
  );
}
