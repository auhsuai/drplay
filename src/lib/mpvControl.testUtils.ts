import type { MpvTrack } from "./mpvControl";

export function audioTrack(overrides: Partial<MpvTrack> = {}): MpvTrack {
  return {
    id: 1,
    type: "audio",
    isDefault: true,
    forced: false,
    selected: false,
    external: false,
    ...overrides,
  };
}
