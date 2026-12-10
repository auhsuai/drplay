import type { PlayerCommand } from "./ids";
import { TRANSPORT_COMMANDS } from "./definitions/transport";
import { TRACK_COMMANDS } from "./definitions/tracks";
import { VOLUME_COMMANDS } from "./definitions/volume";
import { PLAYBACK_COMMANDS } from "./definitions/playback";
import { DELAY_COMMANDS } from "./definitions/delays";
import { VIDEO_COMMANDS } from "./definitions/video";
import { QUEUE_COMMANDS } from "./definitions/queue";
import { PIP_COMMANDS } from "./definitions/pip";
import { SKIP_COMMANDS } from "./definitions/skip";
import { LIBRARY_COMMANDS } from "./definitions/library";

export { VOLUME_STEP } from "./definitions/volume";
export { VIDEO_ZOOM_STEP } from "./definitions/video";

export const COMMAND_DEFINITIONS: readonly PlayerCommand[] = [
  ...TRANSPORT_COMMANDS,
  ...TRACK_COMMANDS,
  ...VOLUME_COMMANDS,
  ...PLAYBACK_COMMANDS,
  ...DELAY_COMMANDS,
  ...VIDEO_COMMANDS,
  ...QUEUE_COMMANDS,
  ...PIP_COMMANDS,
  ...SKIP_COMMANDS,
  // LAST on purpose: registry order IS match priority (first match wins), so a
  // new family may never reorder or shadow a shipped chord. None of these three
  // collides today (Ctrl+Shift+N vs plain N, Ctrl+Arrow vs Ctrl+Alt+Arrow and
  // Shift+Arrow); the position keeps it that way by construction.
  ...LIBRARY_COMMANDS,
];
