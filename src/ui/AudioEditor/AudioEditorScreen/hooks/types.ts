export interface ExportBaseline {
  signature: string;
  clean: boolean;
}

export interface LoadMetrics {
  audioReadyMs?: number;
  waveformReadyMs?: number;
}

export interface EnginePollState {
  basePosition: number;
  at: number;
  playing: boolean;
  endFrame: number;
  sampleRate: number;
}

export interface RenameTarget {
  clipId: string;
  value: string;
}

export interface TrackRenameTarget {
  trackId: string;
  value: string;
}

export interface ResampleTrackTarget {
  trackId: string;
  trackName: string;
  currentRate: number;
}
