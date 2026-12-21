/**
 * Lightweight external store for playback time updates so frequent timeUpdate
 * ticks only re-render SeekBar components instead of the entire App tree.
 */
export interface PlaybackTimeSnapshot {
  currentTime: number;
  duration: number;
}

type Listener = () => void;

let snapshot: PlaybackTimeSnapshot = { currentTime: 0, duration: 0 };
const listeners = new Set<Listener>();

export const playbackTimeStore = {
  getSnapshot(): PlaybackTimeSnapshot {
    return snapshot;
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  setTime(currentTime: number, duration?: number): void {
    const nextTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : snapshot.currentTime;
    const nextDur =
      typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : snapshot.duration;

    if (
      Math.abs(nextTime - snapshot.currentTime) < 0.05 &&
      Math.abs(nextDur - snapshot.duration) < 0.05
    ) {
      return;
    }

    snapshot = { currentTime: nextTime, duration: nextDur };
    for (const listener of listeners) {
      listener();
    }
  },

  reset(duration = 0, startTime = 0): void {
    snapshot = {
      currentTime: Number.isFinite(startTime) ? Math.max(0, startTime) : 0,
      duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
    };
    for (const listener of listeners) {
      listener();
    }
  },
};
