import { memo } from 'react';
import {
  Heart,
  ListPlus,
  Loader2,
  Pause,
  Play,
  Plus,
  Radio,
  SkipForward,
  Trash2,
} from 'lucide-react';
import type { Track } from '../types';

interface TrackRowProps {
  track: Track;
  index: number;
  active: boolean;
  isPlaying: boolean;
  loading: boolean;
  liked: boolean;
  playlistId?: string;
  onPlay: (track: Track) => void;
  onToggleLike: (track: Track) => void;
  onPlayNext: (track: Track) => void;
  onAddToQueue: (track: Track) => void;
  onOpenPlaylistPicker: (track: Track) => void;
  onRemoveFromPlaylist?: (playlistId: string, trackId: string) => void;
}

export const TrackRow = memo(function TrackRow({
  track,
  index,
  active,
  isPlaying,
  loading,
  liked,
  playlistId,
  onPlay,
  onToggleLike,
  onPlayNext,
  onAddToQueue,
  onOpenPlaylistPicker,
  onRemoveFromPlaylist,
}: TrackRowProps) {
  return (
    <div
      className={`track-row ${active ? 'active' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => onPlay(track)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlay(track);
        }
      }}
    >
      <span className="track-index">
        {loading ? (
          <Loader2 size={16} className="spin" />
        ) : active && isPlaying ? (
          <Pause size={15} fill="currentColor" />
        ) : active ? (
          <Play size={15} fill="currentColor" />
        ) : (
          index + 1
        )}
      </span>

      <div className="track-thumb-wrap">
        <img
          src={track.thumbnail}
          alt={track.title}
          className="track-thumb"
          loading="lazy"
        />
      </div>

      <div className="track-info">
        <div className="track-title-line">
          <span className="track-title">{track.title}</span>
          {track.isLive && (
            <span className="live-badge">
              <Radio size={11} /> LIVE
            </span>
          )}
        </div>
        <div className="track-artist">{track.artist}</div>
      </div>

      <div className="track-actions" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className={`row-action-btn ${liked ? 'liked' : ''}`}
          title={liked ? 'เลิกถูกใจ' : 'ถูกใจ'}
          onClick={() => onToggleLike(track)}
        >
          <Heart size={16} fill={liked ? 'currentColor' : 'none'} />
        </button>
        <button
          type="button"
          className="row-action-btn"
          title="เล่นถัดไป (Play Next)"
          onClick={() => onPlayNext(track)}
        >
          <SkipForward size={15} />
        </button>
        <button
          type="button"
          className="row-action-btn"
          title="เพิ่มลงคิว"
          onClick={() => onAddToQueue(track)}
        >
          <ListPlus size={16} />
        </button>
        <button
          type="button"
          className="row-action-btn"
          title="เพิ่มลงเพลย์ลิสต์"
          onClick={() => onOpenPlaylistPicker(track)}
        >
          <Plus size={16} />
        </button>
        {playlistId && onRemoveFromPlaylist && (
          <button
            type="button"
            className="row-action-btn danger"
            title="ลบออกจากเพลย์ลิสต์"
            onClick={() => onRemoveFromPlaylist(playlistId, track.id)}
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>

      <span className={`track-duration ${track.isLive ? 'is-live' : ''}`}>
        {track.isLive ? 'LIVE' : track.durationText}
      </span>
    </div>
  );
});
