import { memo, useState, useSyncExternalStore } from 'react';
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
  const [draftTime, setDraftTime] = useState<number | null>(null);

  const effectiveDuration = isLive ? 0 : duration || fallbackDuration || 0;
  const displayedTime = draftTime !== null ? draftTime : currentTime;
  const seekPercent =
    effectiveDuration > 0 ? Math.min(100, (displayedTime / effectiveDuration) * 100) : 0;

  const sliderBackground = isLive
    ? '#f15e6c'
    : `linear-gradient(to right, #1db954 ${seekPercent}%, #4d4d4d ${seekPercent}%)`;

  const commitSeek = (value?: number) => {
    const target = value ?? draftTime;
    setDraftTime(null);
    if (target !== null && Number.isFinite(target)) {
      onSeek(target);
    }
  };

  const sliderProps = {
    type: 'range' as const,
    className: 'range-slider',
    min: 0,
    max: effectiveDuration || 100,
    step: 0.5,
    value: isLive ? 100 : Math.min(displayedTime, effectiveDuration || 100),
    disabled: disabled || isLive,
    style: { background: sliderBackground },
    onPointerDown: () => setDraftTime(currentTime),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = Number(e.target.value);
      setDraftTime(next);
    },
    onPointerUp: (e: React.PointerEvent<HTMLInputElement>) => {
      commitSeek(Number((e.target as HTMLInputElement).value));
    },
    onPointerCancel: () => setDraftTime(null),
    onKeyUp: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') {
        commitSeek(Number((e.target as HTMLInputElement).value));
      }
    },
  };

  if (variant === 'fullscreen') {
    return (
      <div className="fs-seek">
        <input {...sliderProps} />
        <div className="fs-time-row">
          <span>{isLive ? 'LIVE' : formatDuration(displayedTime)}</span>
          <span>{isLive ? 'LIVE' : formatDuration(effectiveDuration)}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="seek-row desktop-only">
      <span className="time-label">{isLive ? 'LIVE' : formatDuration(displayedTime)}</span>
      <input {...sliderProps} />
      <span className="time-label">{isLive ? 'LIVE' : formatDuration(effectiveDuration)}</span>
    </div>
  );
});
