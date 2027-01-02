import { useEffect, useState } from "react";

import {
  getMediaDownloadSpeed,
  subscribeMediaDownloadSpeed,
  type MediaDownloadSpeed,
} from "../utils/mediaDownloadSpeed";

/**
 * Live read of the media download speed preference. Storage is the single
 * source of truth and every change (same window via the setter event, other
 * windows via `storage`) re-reads it into React state, so Settings and an
 * already-mounted download hook follow each other without a restart.
 */
export function useMediaDownloadSpeed(): MediaDownloadSpeed {
  const [speed, setSpeed] = useState<MediaDownloadSpeed>(getMediaDownloadSpeed);

  useEffect(() => {
    const refresh = (): void => {
      setSpeed(getMediaDownloadSpeed());
    };
    refresh();
    return subscribeMediaDownloadSpeed(refresh);
  }, []);

  return speed;
}
