import {
  PLAYER_COMMAND_IDS,
  type PlayerCommandId,
} from "../../../player/commands/ids";

/**
 * Fixed group order. Commands are grouped by ID (not by module) so the screen
 * stays stable when a definition file is split, and every id is listed exactly
 * once — `ShortcutsSection.test.tsx` asserts the union equals
 * `PLAYER_COMMAND_IDS`, so a new command cannot silently miss the screen.
 */
export const SHORTCUT_GROUP_KEYS = [
  "transport",
  "seek",
  "tracks",
  "volume",
  "speed",
  "delay",
  "video",
  "queue",
  "pip",
  // Appended LAST on purpose: this array is the on-screen order, so the nine
  // player groups keep the order users already know and the library chords
  // (the newest family) land at the bottom instead of splitting playback.
  "library",
] as const;

export type ShortcutGroupKey = (typeof SHORTCUT_GROUP_KEYS)[number];

export const SHORTCUT_GROUP_COMMAND_IDS: Readonly<
  Record<ShortcutGroupKey, readonly PlayerCommandId[]>
> = {
  transport: [
    PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
    PLAYER_COMMAND_IDS.PLAYER_STOP,
    PLAYER_COMMAND_IDS.PLAYER_PREVIOUS,
    PLAYER_COMMAND_IDS.PLAYER_NEXT,
  ],
  seek: [
    PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_5,
    PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_5,
    PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_1,
    PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_1,
    PLAYER_COMMAND_IDS.PLAYER_SEEK_FORWARD_60,
    PLAYER_COMMAND_IDS.PLAYER_SEEK_BACKWARD_60,
  ],
  tracks: [
    PLAYER_COMMAND_IDS.PLAYER_AUDIO_NEXT,
    PLAYER_COMMAND_IDS.PLAYER_AUDIO_PREV,
    PLAYER_COMMAND_IDS.PLAYER_SUBTITLE_NEXT,
    PLAYER_COMMAND_IDS.PLAYER_SUBTITLE_VISIBLE,
  ],
  volume: [
    PLAYER_COMMAND_IDS.PLAYER_MUTE,
    PLAYER_COMMAND_IDS.PLAYER_VOLUME_UP,
    PLAYER_COMMAND_IDS.PLAYER_VOLUME_DOWN,
  ],
  speed: [
    PLAYER_COMMAND_IDS.PLAYER_SPEED_DOWN,
    PLAYER_COMMAND_IDS.PLAYER_SPEED_UP,
    PLAYER_COMMAND_IDS.PLAYER_SPEED_NORMAL,
  ],
  delay: [
    PLAYER_COMMAND_IDS.PLAYER_SUB_DELAY_DOWN,
    PLAYER_COMMAND_IDS.PLAYER_SUB_DELAY_UP,
    PLAYER_COMMAND_IDS.PLAYER_SUB_DELAY_RESET,
    PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_DOWN,
    PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_UP,
    PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_RESET,
  ],
  video: [
    PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
    PLAYER_COMMAND_IDS.PLAYER_ASPECT_CYCLE,
    PLAYER_COMMAND_IDS.PLAYER_DEINTERLACE_CYCLE,
    PLAYER_COMMAND_IDS.PLAYER_FIT_WINDOW,
    PLAYER_COMMAND_IDS.PLAYER_ZOOM_IN,
    PLAYER_COMMAND_IDS.PLAYER_ZOOM_OUT,
    PLAYER_COMMAND_IDS.PLAYER_SNAPSHOT,
    PLAYER_COMMAND_IDS.PLAYER_MEDIA_INFO,
    PLAYER_COMMAND_IDS.PLAYER_AB_LOOP,
  ],
  queue: [
    PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE,
    PLAYER_COMMAND_IDS.PLAYER_PLAYMODE_CYCLE,
    PLAYER_COMMAND_IDS.PLAYER_SHUFFLE,
    // Skip-segment sits with the queue group because that group is where the
    // PLAYBACK-adjustment chords live (queue visibility, play mode, shuffle):
    // a skip command changes what the player does with the current track, not
    // what it plays next, so it does not belong in transport/seek either. A
    // group of its own would add a heading and an icon for a single,
    // context-only chord, which reads as more important than it is.
    PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
  ],
  pip: [PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE],
  // Library chords: they act on the file list, not the player bar, so they get
  // their own heading — same icon tile, one level down, like every other group.
  library: [
    PLAYER_COMMAND_IDS.LIBRARY_NEW_FOLDER,
    PLAYER_COMMAND_IDS.LIBRARY_PAGE_PREV,
    PLAYER_COMMAND_IDS.LIBRARY_PAGE_NEXT,
  ],
};
