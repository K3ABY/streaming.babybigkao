import { memo, useSyncExternalStore } from 'react';
import { playbackTimeStore } from '../services/playbackTimeStore';
import { formatDuration } from '../services/youtube';

interface SeekBarProps {
  disabled: boolean;
  isLive: boolean;
  fallbackDuration: number;
  variant: 'bar' | 'fullscreen';
  onSeek: (seconds: number) => void;
}

export const SeekBar = memo(function SeekBar({
  disabled,
  isLive,
  fallbackDuration,
  variant,
  onSeek,
}: SeekBarProps) {
  const { currentTime, duration } = useSyncExternalStore(
    playbackTimeStore.subscribe,
    playbackTimeStore.getSnapshot
  );

  const effectiveDuration = isLive ? 0 : duration || fallbackDuration || 0;
  const seekPercent =
    effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;

  const sliderBackground = isLive
    ? '#f15e6c'
    : `linear-gradient(to right, #1db954 ${seekPercent}%, #4d4d4d ${seekPercent}%)`;

  if (variant === 'fullscreen') {
    return (
      <div className="fs-seek">
        <input
          type="range"
          className="range-slider"
          min={0}
          max={effectiveDuration || 100}
          step={0.5}
          value={isLive ? 100 : Math.min(currentTime, effectiveDuration || 100)}
          disabled={disabled || isLive}
          onChange={(e) => onSeek(Number(e.target.value))}
          style={{ background: sliderBackground }}
        />
        <div className="fs-time-row">
          <span>{isLive ? 'LIVE' : formatDuration(currentTime)}</span>
          <span>{isLive ? 'LIVE' : formatDuration(effectiveDuration)}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="seek-row desktop-only">
      <span className="time-label">{isLive ? 'LIVE' : formatDuration(currentTime)}</span>
      <input
        type="range"
        className="range-slider"
        min={0}
        max={effectiveDuration || 100}
        step={0.5}
        value={isLive ? 100 : Math.min(currentTime, effectiveDuration || 100)}
        disabled={disabled || isLive}
        onChange={(e) => onSeek(Number(e.target.value))}
        style={{ background: sliderBackground }}
      />
      <span className="time-label">{isLive ? 'LIVE' : formatDuration(effectiveDuration)}</span>
    </div>
  );
});
