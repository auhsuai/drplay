import { useEffect, useState } from "react";

import {
  getMediaDownloadCooldownConfig,
  subscribeMediaDownloadCooldown,
  type MediaDownloadCooldownConfig,
} from "../utils/mediaDownloadCooldown";

/**
 * Live read of the media download cooldown preference. Same contract as the
 * display-settings hooks: storage is the single source of truth and every
 * change (same window via the setter event, other windows via `storage`)
 * re-reads it into React state, so Settings and an already-mounted download
 * hook follow each other without a restart.
 */
export function useMediaDownloadCooldownConfig(): MediaDownloadCooldownConfig {
  const [config, setConfig] = useState(getMediaDownloadCooldownConfig);

  useEffect(() => {
    const refresh = (): void => {
      setConfig(getMediaDownloadCooldownConfig());
    };
    refresh();
    return subscribeMediaDownloadCooldown(refresh);
  }, []);

  return config;
}
