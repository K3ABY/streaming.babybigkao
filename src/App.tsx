import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Heart,
  Home,
  ListMusic,
  ListPlus,
  Loader2,
  Maximize2,
  Music,
  Pause,
  Pencil,
  Play,
  Plus,
  Radio,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { createPlayerAdapter, type AudioPlayerAdapter } from './services/player';
import {
  createPlaylistObject,
  loadLikedTracks,
  loadPlaylists,
  loadRecentTracks,
  saveLikedTracks,
  savePlaylists,
  saveRecentTracks,
} from './services/storage';
import {
  formatDuration,
  getAudioStream,
  getRelatedTracks,
  searchYouTube,
} from './services/youtube';
import type { Playlist, RepeatMode, Track } from './types';

type ActiveTab = 'search' | 'liked' | 'playlists';

const QUICK_SEARCHES = [
  'Three Man Down',
  'Bowkylion',
  'Jeff Satur',
  'Lofi Hip Hop',
  'YOASOBI',
  'The Weeknd',
];

export default function App() {
  // Navigation & Library
  const [activeTab, setActiveTab] = useState<ActiveTab>('search');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [likedTracks, setLikedTracks] = useState<Track[]>(loadLikedTracks);
  const [playlists, setPlaylists] = useState<Playlist[]>(loadPlaylists);
  const [recentTracks, setRecentTracks] = useState<Track[]>(loadRecentTracks);

  // Playlist creation / renaming / picker
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [renamingPlaylistId, setRenamingPlaylistId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [playlistPickerTrack, setPlaylistPickerTrack] = useState<Track | null>(null);

  // Search
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Playback & Decoupled Queue
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [loadingTrackId, setLoadingTrackId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.85);
  const [isMuted, setIsMuted] = useState(false);
  const [shuffle, setShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off');
  const [autoplayLoading, setAutoplayLoading] = useState(false);

  // Overlays
  const [fullScreenOpen, setFullScreenOpen] = useState(false);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);

  // Refs for race-condition prevention & stable media callbacks
  const playerRef = useRef<AudioPlayerAdapter | null>(null);
  const loadGenerationRef = useRef(0);
  const playedIdsRef = useRef<Set<string>>(new Set());
  const currentTimeRef = useRef(0);
  const queueRef = useRef<Track[]>([]);
  const queueIndexRef = useRef(-1);
  const currentTrackRef = useRef<Track | null>(null);
  const shuffleRef = useRef(false);
  const repeatModeRef = useRef<RepeatMode>('off');
  const toastTimerRef = useRef<number | null>(null);

  currentTimeRef.current = currentTime;
  queueRef.current = queue;
  queueIndexRef.current = queueIndex;
  currentTrackRef.current = currentTrack;
  shuffleRef.current = shuffle;
  repeatModeRef.current = repeatMode;

  const likedIdSet = useMemo(() => new Set(likedTracks.map((t) => t.id)), [likedTracks]);
  const selectedPlaylist = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) ?? null,
    [playlists, selectedPlaylistId]
  );

  // Persist localStorage
  useEffect(() => {
    saveRecentTracks(recentTracks);
  }, [recentTracks]);

  useEffect(() => {
    saveLikedTracks(likedTracks);
  }, [likedTracks]);

  useEffect(() => {
    savePlaylists(playlists);
  }, [playlists]);

  function showToast(message: string) {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }

  // Stable callback ref so MediaSession / NativeAudio listeners never re-register on timeUpdate
  const transportRef = useRef({
    onEnded: () => {},
    onNext: () => {},
    onPrev: () => {},
  });

  // Initialize unified player adapter ONCE
  useEffect(() => {
    const adapter = createPlayerAdapter({
      onStateChange: (state) => {
        setIsPlaying(state.isPlaying);
        if (typeof state.currentTime === 'number' && Number.isFinite(state.currentTime)) {
          setCurrentTime(state.currentTime);
        }
        if (
          typeof state.duration === 'number' &&
          Number.isFinite(state.duration) &&
          state.duration > 0
        ) {
          setDuration(state.duration);
        }
      },
      onTimeUpdate: (time, dur) => {
        setCurrentTime(time);
        if (Number.isFinite(dur) && dur > 0) {
          setDuration(dur);
        }
      },
      onEnded: () => transportRef.current.onEnded(),
      onNextRequested: () => transportRef.current.onNext(),
      onPrevRequested: () => transportRef.current.onPrev(),
      onError: (message) => {
        setIsPlaying(false);
        setLoadingTrackId(null);
        setError(`เกิดข้อผิดพลาดในการเล่นเสียง: ${message}`);
      },
    });

    playerRef.current = adapter;
    adapter.setVolume(volume).catch(() => {});

    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      adapter.destroy();
      playerRef.current = null;
    };
  }, []);

  // Sync audio volume
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    player.setVolume(isMuted ? 0 : volume).catch(() => {});
  }, [volume, isMuted]);

  async function runSearch(searchTerm: string) {
    const trimmed = searchTerm.trim();
    if (!trimmed) return;
    setActiveTab('search');
    setQuery(trimmed);
    setSearching(true);
    setError(null);
    try {
      const tracks = await searchYouTube(trimmed);
      setResults(tracks);
      if (tracks.length === 0) {
        setError('ไม่พบเพลงที่ตรงกับคำค้นหา ลองคำอื่นดูนะครับ');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ค้นหาไม่สำเร็จ');
    } finally {
      setSearching(false);
    }
  }

  async function startTrackPlayback(track: Track) {
    const player = playerRef.current;
    if (!player) return;

    const generation = ++loadGenerationRef.current;
    setError(null);
    setLoadingTrackId(track.id);
    setCurrentTrack(track);
    setCurrentTime(0);
    setDuration(track.isLive ? 0 : track.duration || 0);

    try {
      const stream = await getAudioStream(track.id);
      if (generation !== loadGenerationRef.current) return;

      await player.loadAndPlay(track, stream);
      if (generation !== loadGenerationRef.current) return;

      playedIdsRef.current.add(track.id);
      setRecentTracks((prev) => {
        const filtered = prev.filter((t) => t.id !== track.id);
        return [track, ...filtered].slice(0, 20);
      });
    } catch (err) {
      if (generation !== loadGenerationRef.current) return;
      setIsPlaying(false);
      setError(
        `เล่นเพลง "${track.title}" ไม่ได้: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`
      );
    } finally {
      if (generation === loadGenerationRef.current) {
        setLoadingTrackId(null);
      }
    }
  }

  async function playTrackFromList(track: Track, sourceList: Track[]) {
    const player = playerRef.current;
    if (!player) return;

    // Toggle play/pause if clicking currently loaded track
    if (currentTrack?.id === track.id && loadingTrackId === null) {
      if (isPlaying) {
        await player.pause().catch(() => {});
      } else {
        await player.play().catch(() => {});
      }
      return;
    }

    // Snapshot source list into decoupled queue
    const snapshot = sourceList.length > 0 ? [...sourceList] : [track];
    let idx = snapshot.findIndex((t) => t.id === track.id);
    if (idx === -1) {
      snapshot.unshift(track);
      idx = 0;
    }

    setQueue(snapshot);
    setQueueIndex(idx);
    await startTrackPlayback(track);
  }

  async function playQueueItem(index: number) {
    const q = queueRef.current;
    if (index < 0 || index >= q.length) return;
    setQueueIndex(index);
    await startTrackPlayback(q[index]);
  }

  function handlePlayNext(track: Track) {
    setQueue((prev) => {
      if (prev.length === 0 || queueIndexRef.current < 0) {
        return [track];
      }
      const next = [...prev];
      const insertAt = Math.min(queueIndexRef.current + 1, next.length);
      next.splice(insertAt, 0, track);
      return next;
    });
    showToast(`เพิ่ม "${track.title}" เป็นเพลงถัดไป`);
  }

  function handleAddToQueue(track: Track) {
    setQueue((prev) => [...prev, track]);
    showToast(`เพิ่ม "${track.title}" ลงคิวแล้ว`);
  }

  function handleRemoveFromQueue(index: number) {
    if (index === queueIndex) return;
    setQueue((prev) => prev.filter((_, i) => i !== index));
    if (index < queueIndex) {
      setQueueIndex((idx) => Math.max(0, idx - 1));
    }
  }

  async function advanceTrack(isAutoEnd: boolean) {
    const q = queueRef.current;
    const idx = queueIndexRef.current;
    const current = currentTrackRef.current;
    const mode = repeatModeRef.current;
    const isShuffle = shuffleRef.current;

    if (!current) return;

    // Repeat One on natural track end
    if (isAutoEnd && mode === 'one') {
      const player = playerRef.current;
      if (player) {
        await player.seekTo(0).catch(() => {});
        await player.play().catch(() => {});
      }
      return;
    }

    if (q.length === 0) return;

    // Shuffle mode: pick another track in queue
    if (isShuffle && q.length > 1) {
      let nextIdx = idx;
      for (let tries = 0; tries < 6 && nextIdx === idx; tries++) {
        nextIdx = Math.floor(Math.random() * q.length);
      }
      setQueueIndex(nextIdx);
      await startTrackPlayback(q[nextIdx]);
      return;
    }

    // Normal next track in queue
    if (idx >= 0 && idx + 1 < q.length) {
      const nextIdx = idx + 1;
      setQueueIndex(nextIdx);
      await startTrackPlayback(q[nextIdx]);
      return;
    }

    // Repeat All wraps back to start of queue
    if (mode === 'all' && q.length > 0) {
      setQueueIndex(0);
      await startTrackPlayback(q[0]);
      return;
    }

    // Autoplay via YouTube /youtubei/v1/next when at end of queue and repeat is off
    if (mode === 'off') {
      setAutoplayLoading(true);
      try {
        const related = await getRelatedTracks(current.id);
        const existingIds = new Set(q.map((t) => t.id));
        const fresh = related.filter(
          (t) => !playedIdsRef.current.has(t.id) && !existingIds.has(t.id) && !t.isLive
        );
        if (fresh.length > 0) {
          const nextIdx = q.length;
          const updatedQueue = [...q, ...fresh];
          setQueue(updatedQueue);
          setQueueIndex(nextIdx);
          await startTrackPlayback(fresh[0]);
        }
      } catch {
        // Silent fallback if related fetch fails
      } finally {
        setAutoplayLoading(false);
      }
    }
  }

  function handlePrev() {
    const player = playerRef.current;
    const current = currentTrackRef.current;
    if (player && current && !current.isLive && currentTimeRef.current > 3) {
      player.seekTo(0).catch(() => {});
      setCurrentTime(0);
      return;
    }
    const q = queueRef.current;
    const idx = queueIndexRef.current;
    if (idx > 0 && idx - 1 < q.length) {
      const prevIdx = idx - 1;
      setQueueIndex(prevIdx);
      startTrackPlayback(q[prevIdx]);
    } else if (repeatModeRef.current === 'all' && q.length > 0) {
      const lastIdx = q.length - 1;
      setQueueIndex(lastIdx);
      startTrackPlayback(q[lastIdx]);
    }
  }

  transportRef.current = {
    onEnded: () => {
      advanceTrack(true);
    },
    onNext: () => {
      advanceTrack(false);
    },
    onPrev: handlePrev,
  };

  function handleTogglePlay() {
    const player = playerRef.current;
    if (!player || !currentTrack) return;
    if (isPlaying) {
      player.pause().catch(() => {});
    } else {
      player.play().catch(() => {});
    }
  }

  function handleSeek(value: number) {
    const player = playerRef.current;
    if (!player || currentTrack?.isLive) return;
    setCurrentTime(value);
    player.seekTo(value).catch(() => {});
  }

  function cycleRepeatMode() {
    setRepeatMode((prev) => (prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'));
  }

  // Likes
  function toggleLike(track: Track) {
    const alreadyLiked = likedIdSet.has(track.id);
    if (alreadyLiked) {
      setLikedTracks((prev) => prev.filter((t) => t.id !== track.id));
      showToast('ลบออกจากเพลงที่ถูกใจ');
    } else {
      setLikedTracks((prev) => [track, ...prev]);
      showToast('เพิ่มในเพลงที่ถูกใจแล้ว');
    }
  }

  // Playlists
  function handleCreatePlaylist(e: React.FormEvent) {
    e.preventDefault();
    const name = newPlaylistName.trim();
    if (!name) return;
    const pl = createPlaylistObject(name);
    setPlaylists((prev) => [pl, ...prev]);
    setNewPlaylistName('');
    setSelectedPlaylistId(pl.id);
    showToast(`สร้างเพลย์ลิสต์ "${pl.name}" แล้ว`);
  }

  function handleRenamePlaylist(playlistId: string) {
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    setPlaylists((prev) =>
      prev.map((p) => (p.id === playlistId ? { ...p, name: trimmed } : p))
    );
    setRenamingPlaylistId(null);
    setRenameValue('');
    showToast('เปลี่ยนชื่อเพลย์ลิสต์แล้ว');
  }

  function handleDeletePlaylist(playlistId: string) {
    setPlaylists((prev) => prev.filter((p) => p.id !== playlistId));
    if (selectedPlaylistId === playlistId) {
      setSelectedPlaylistId(null);
    }
    showToast('ลบเพลย์ลิสต์แล้ว');
  }

  function handleAddTrackToPlaylist(playlistId: string, track: Track) {
    let added = false;
    setPlaylists((prev) =>
      prev.map((p) => {
        if (p.id !== playlistId) return p;
        if (p.tracks.some((t) => t.id === track.id)) return p;
        added = true;
        return { ...p, tracks: [...p.tracks, track] };
      })
    );
    setPlaylistPickerTrack(null);
    showToast(added ? 'เพิ่มเพลงเข้าเพลย์ลิสต์แล้ว' : 'เพลงนี้อยู่ในเพลย์ลิสต์แล้ว');
  }

  function handleRemoveTrackFromPlaylist(playlistId: string, trackId: string) {
    setPlaylists((prev) =>
      prev.map((p) =>
        p.id === playlistId
          ? { ...p, tracks: p.tracks.filter((t) => t.id !== trackId) }
          : p
      )
    );
  }

  const effectiveDuration = currentTrack?.isLive ? 0 : duration || currentTrack?.duration || 0;
  const seekPercent =
    effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;

  const canGoNext =
    Boolean(currentTrack) &&
    (queueIndex + 1 < queue.length || repeatMode === 'all' || repeatMode === 'off' || shuffle);

  function renderTrackList(tracks: Track[], options?: { playlistId?: string }) {
    return (
      <div className="track-list">
        {tracks.map((track, idx) => {
          const active = currentTrack?.id === track.id;
          const loading = loadingTrackId === track.id;
          const liked = likedIdSet.has(track.id);

          return (
            <div
              key={`${track.id}-${idx}`}
              className={`track-row ${active ? 'active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => playTrackFromList(track, tracks)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  playTrackFromList(track, tracks);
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
                  idx + 1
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
                  onClick={() => toggleLike(track)}
                >
                  <Heart size={16} fill={liked ? 'currentColor' : 'none'} />
                </button>
                <button
                  type="button"
                  className="row-action-btn"
                  title="เล่นถัดไป (Play Next)"
                  onClick={() => handlePlayNext(track)}
                >
                  <SkipForward size={15} />
                </button>
                <button
                  type="button"
                  className="row-action-btn"
                  title="เพิ่มลงคิว"
                  onClick={() => handleAddToQueue(track)}
                >
                  <ListPlus size={16} />
                </button>
                <button
                  type="button"
                  className="row-action-btn"
                  title="เพิ่มลงเพลย์ลิสต์"
                  onClick={() => setPlaylistPickerTrack(track)}
                >
                  <Plus size={16} />
                </button>
                {options?.playlistId && (
                  <button
                    type="button"
                    className="row-action-btn danger"
                    title="ลบออกจากเพลย์ลิสต์"
                    onClick={() => handleRemoveTrackFromPlaylist(options.playlistId!, track.id)}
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
        })}
      </div>
    );
  }

  return (
    <div className="app-shell">
      {/* Desktop Left Sidebar */}
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Music size={18} strokeWidth={2.5} />
          </div>
          <div>
            <div className="brand-title">Kao Stream</div>
            <div className="brand-sub">YouTube Audio</div>
          </div>
        </div>

        <nav className="sidebar-nav">
          <button
            type="button"
            className={`nav-item ${activeTab === 'search' ? 'active' : ''}`}
            onClick={() => setActiveTab('search')}
          >
            <Home size={18} />
            <span>หน้าหลัก / ค้นหา</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'liked' ? 'active' : ''}`}
            onClick={() => setActiveTab('liked')}
          >
            <Heart size={18} />
            <span>เพลงที่ถูกใจ</span>
            <span className="nav-badge">{likedTracks.length}</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'playlists' ? 'active' : ''}`}
            onClick={() => setActiveTab('playlists')}
          >
            <ListMusic size={18} />
            <span>เพลย์ลิสต์</span>
            <span className="nav-badge">{playlists.length}</span>
          </button>
        </nav>

        <div className="sidebar-section">
          <div className="sidebar-heading">ฟังล่าสุด</div>
          {recentTracks.length === 0 ? (
            <div className="empty-hint">ยังไม่มีประวัติการฟัง</div>
          ) : (
            <div className="recent-list">
              {recentTracks.map((track) => {
                const active = currentTrack?.id === track.id;
                return (
                  <button
                    key={track.id}
                    type="button"
                    className={`recent-item ${active ? 'active' : ''}`}
                    onClick={() => playTrackFromList(track, recentTracks)}
                  >
                    <img src={track.thumbnail} alt={track.title} className="recent-thumb" />
                    <div className="recent-meta">
                      <div className="recent-title">{track.title}</div>
                      <div className="recent-artist">{track.artist}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <main className="main-view">
        <header className="top-bar">
          <form
            className="search-form"
            onSubmit={(e) => {
              e.preventDefault();
              runSearch(query);
            }}
          >
            <Search size={18} className="search-icon" />
            <input
              type="text"
              className="search-input"
              placeholder="ค้นหาเพลง, ศิลปิน จาก YouTube..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="search-clear"
                onClick={() => setQuery('')}
                aria-label="ล้างคำค้นหา"
              >
                <X size={16} />
              </button>
            )}
            <button type="submit" className="search-submit" disabled={searching}>
              ค้นหา
            </button>
          </form>
        </header>

        <div className="content-scroll">
          {error && (
            <div className="status-banner">
              <span>{error}</span>
              <button
                type="button"
                className="banner-close"
                onClick={() => setError(null)}
                aria-label="ปิดข้อความแจ้งเตือน"
              >
                <X size={15} />
              </button>
            </div>
          )}

          {activeTab === 'search' && (
            <>
              {searching ? (
                <div className="loading-state">
                  <Loader2 size={22} className="spin" />
                  <span>กำลังค้นหาบน YouTube...</span>
                </div>
              ) : results.length > 0 ? (
                <>
                  <div className="results-header">
                    <h2>ผลการค้นหา</h2>
                    <span className="results-count">{results.length} รายการ</span>
                  </div>
                  {renderTrackList(results)}
                </>
              ) : (
                <div className="hero-empty">
                  <h1>อยากฟังเพลงอะไรวันนี้?</h1>
                  <p>ค้นหาเพลงจาก YouTube สร้างเพลย์ลิสต์ และจัดคิวเพลงของคุณได้เลย</p>
                  <div className="chip-row">
                    {QUICK_SEARCHES.map((term) => (
                      <button
                        key={term}
                        type="button"
                        className="chip"
                        onClick={() => runSearch(term)}
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                  {recentTracks.length > 0 && (
                    <div className="mobile-recent-section">
                      <div className="results-header" style={{ marginTop: 24 }}>
                        <h2>ฟังล่าสุด</h2>
                        <span className="results-count">{recentTracks.length} เพลง</span>
                      </div>
                      {renderTrackList(recentTracks.slice(0, 8))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {activeTab === 'liked' && (
            <>
              <div className="results-header">
                <h2>เพลงที่ถูกใจ</h2>
                <span className="results-count">{likedTracks.length} เพลง</span>
              </div>
              {likedTracks.length === 0 ? (
                <div className="hero-empty">
                  <p>ยังไม่มีเพลงที่ถูกใจ กดปุ่มหัวใจที่เพลงใดก็ได้เพื่อบันทึกไว้ที่นี่</p>
                </div>
              ) : (
                renderTrackList(likedTracks)
              )}
            </>
          )}

          {activeTab === 'playlists' && (
            <div className="playlists-view">
              <div className="results-header">
                <h2>เพลย์ลิสต์ของคุณ</h2>
                <span className="results-count">{playlists.length} เพลย์ลิสต์</span>
              </div>

              <form className="playlist-create-form" onSubmit={handleCreatePlaylist}>
                <input
                  type="text"
                  className="playlist-input"
                  placeholder="ชื่อเพลย์ลิสต์ใหม่..."
                  value={newPlaylistName}
                  onChange={(e) => setNewPlaylistName(e.target.value)}
                />
                <button type="submit" className="playlist-create-btn">
                  <Plus size={16} /> สร้าง
                </button>
              </form>

              {playlists.length === 0 ? (
                <div className="hero-empty">
                  <p>ยังไม่มีเพลย์ลิสต์ ลองตั้งชื่อด้านบนแล้วกดสร้างได้เลย</p>
                </div>
              ) : (
                <>
                  <div className="playlist-grid">
                    {playlists.map((pl) => {
                      const isSelected = selectedPlaylistId === pl.id;
                      const isRenaming = renamingPlaylistId === pl.id;
                      return (
                        <div
                          key={pl.id}
                          className={`playlist-card ${isSelected ? 'active' : ''}`}
                          onClick={() => setSelectedPlaylistId(pl.id)}
                        >
                          <div className="playlist-card-head">
                            {isRenaming ? (
                              <form
                                className="rename-form"
                                onClick={(e) => e.stopPropagation()}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  handleRenamePlaylist(pl.id);
                                }}
                              >
                                <input
                                  type="text"
                                  className="rename-input"
                                  value={renameValue}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                  autoFocus
                                />
                                <button type="submit" className="rename-save">
                                  บันทึก
                                </button>
                              </form>
                            ) : (
                              <div className="playlist-card-title">{pl.name}</div>
                            )}

                            <div
                              className="playlist-card-actions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className="row-action-btn"
                                title="เปลี่ยนชื่อ"
                                onClick={() => {
                                  setRenamingPlaylistId(pl.id);
                                  setRenameValue(pl.name);
                                }}
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                className="row-action-btn danger"
                                title="ลบเพลย์ลิสต์"
                                onClick={() => handleDeletePlaylist(pl.id)}
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </div>
                          <div className="playlist-card-count">{pl.tracks.length} เพลง</div>
                        </div>
                      );
                    })}
                  </div>

                  {selectedPlaylist && (
                    <div className="selected-playlist-section">
                      <div className="results-header">
                        <h2>{selectedPlaylist.name}</h2>
                        <span className="results-count">{selectedPlaylist.tracks.length} เพลง</span>
                      </div>
                      {selectedPlaylist.tracks.length === 0 ? (
                        <p className="empty-hint">
                          ยังไม่มีเพลงในเพลย์ลิสต์นี้ กดปุ่ม + ที่แถวเพลงเพื่อเพิ่มเข้ามา
                        </p>
                      ) : (
                        renderTrackList(selectedPlaylist.tracks, {
                          playlistId: selectedPlaylist.id,
                        })
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Bottom Player Bar (Desktop Full / Mobile Mini Player) */}
      <footer className="player-bar">
        <div
          className="now-playing"
          role="button"
          tabIndex={0}
          onClick={() => {
            if (currentTrack) setFullScreenOpen(true);
          }}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && currentTrack) {
              setFullScreenOpen(true);
            }
          }}
        >
          {currentTrack ? (
            <>
              <img src={currentTrack.thumbnail} alt={currentTrack.title} className="now-thumb" />
              <div className="now-meta">
                <div className="now-title">{currentTrack.title}</div>
                <div className="now-artist">{currentTrack.artist}</div>
              </div>
              <button
                type="button"
                className={`icon-btn like-bar-btn ${likedIdSet.has(currentTrack.id) ? 'liked' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleLike(currentTrack);
                }}
                aria-label="ถูกใจ"
              >
                <Heart
                  size={18}
                  fill={likedIdSet.has(currentTrack.id) ? 'currentColor' : 'none'}
                />
              </button>
            </>
          ) : (
            <>
              <div className="now-thumb-placeholder">
                <Music size={22} />
              </div>
              <div className="now-meta">
                <div className="now-title">ยังไม่ได้เลือกเพลง</div>
                <div className="now-artist">ค้นหาและกดเลือกเพลงเพื่อเริ่มฟัง</div>
              </div>
            </>
          )}
        </div>

        <div className="player-center">
          <div className="transport-controls">
            <button
              type="button"
              className={`icon-btn desktop-only ${shuffle ? 'active-mode' : ''}`}
              onClick={() => setShuffle((s) => !s)}
              aria-label="สุ่มเพลง"
              title="สุ่มเพลง (Shuffle)"
            >
              <Shuffle size={17} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={handlePrev}
              disabled={!currentTrack}
              aria-label="เพลงก่อนหน้า"
            >
              <SkipBack size={19} fill="currentColor" />
            </button>
            <button
              type="button"
              className="play-btn"
              onClick={handleTogglePlay}
              disabled={!currentTrack || loadingTrackId !== null}
              aria-label={isPlaying ? 'หยุดชั่วคราว' : 'เล่น'}
            >
              {loadingTrackId || autoplayLoading ? (
                <Loader2 size={18} className="spin" />
              ) : isPlaying ? (
                <Pause size={18} fill="currentColor" />
              ) : (
                <Play size={18} fill="currentColor" style={{ marginLeft: 2 }} />
              )}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => advanceTrack(false)}
              disabled={!canGoNext || autoplayLoading}
              aria-label="เพลงถัดไป"
            >
              <SkipForward size={19} fill="currentColor" />
            </button>
            <button
              type="button"
              className={`icon-btn desktop-only ${repeatMode !== 'off' ? 'active-mode' : ''}`}
              onClick={cycleRepeatMode}
              aria-label="เล่นซ้ำ"
              title={`เล่นซ้ำ: ${repeatMode}`}
            >
              {repeatMode === 'one' ? <Repeat1 size={17} /> : <Repeat size={17} />}
            </button>
          </div>

          <div className="seek-row desktop-only">
            <span className="time-label">
              {currentTrack?.isLive ? 'LIVE' : formatDuration(currentTime)}
            </span>
            <input
              type="range"
              className="range-slider"
              min={0}
              max={effectiveDuration || 100}
              step={0.5}
              value={currentTrack?.isLive ? 100 : Math.min(currentTime, effectiveDuration || 100)}
              disabled={!currentTrack || Boolean(currentTrack.isLive)}
              onChange={(e) => handleSeek(Number(e.target.value))}
              style={{
                background: currentTrack?.isLive
                  ? '#f15e6c'
                  : `linear-gradient(to right, #1db954 ${seekPercent}%, #4d4d4d ${seekPercent}%)`,
              }}
            />
            <span className="time-label">
              {currentTrack?.isLive ? 'LIVE' : formatDuration(effectiveDuration)}
            </span>
          </div>
        </div>

        <div className="volume-controls">
          <button
            type="button"
            className={`icon-btn ${queueDrawerOpen ? 'active-mode' : ''}`}
            onClick={() => setQueueDrawerOpen((o) => !o)}
            aria-label="คิวเพลง"
            title="คิวเพลง"
          >
            <ListMusic size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setIsMuted((m) => !m)}
            aria-label={isMuted ? 'เปิดเสียง' : 'ปิดเสียง'}
          >
            {isMuted || volume === 0 ? <VolumeX size={19} /> : <Volume2 size={19} />}
          </button>
          <input
            type="range"
            className="range-slider volume-slider"
            min={0}
            max={1}
            step={0.01}
            value={isMuted ? 0 : volume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              if (v > 0 && isMuted) setIsMuted(false);
            }}
            style={{
              background: `linear-gradient(to right, #1db954 ${(isMuted ? 0 : volume) * 100}%, #4d4d4d ${(isMuted ? 0 : volume) * 100}%)`,
            }}
          />
          <button
            type="button"
            className="icon-btn"
            disabled={!currentTrack}
            onClick={() => setFullScreenOpen(true)}
            aria-label="เปิดเต็มจอ"
            title="เปิดหน้าต่างเล่นเพลงเต็มจอ"
          >
            <Maximize2 size={16} />
          </button>
        </div>
      </footer>

      {/* Mobile / Tablet Bottom Navigation Bar */}
      <nav className="mobile-bottom-nav">
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'search' ? 'active' : ''}`}
          onClick={() => setActiveTab('search')}
        >
          <Home size={20} />
          <span>ค้นหา</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'liked' ? 'active' : ''}`}
          onClick={() => setActiveTab('liked')}
        >
          <Heart size={20} />
          <span>ถูกใจ</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${activeTab === 'playlists' ? 'active' : ''}`}
          onClick={() => setActiveTab('playlists')}
        >
          <ListMusic size={20} />
          <span>เพลย์ลิสต์</span>
        </button>
      </nav>

      {/* Queue Drawer */}
      {queueDrawerOpen && (
        <div className="queue-drawer-backdrop" onClick={() => setQueueDrawerOpen(false)}>
          <aside className="queue-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <h3>คิวเพลง ({queue.length})</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setQueueDrawerOpen(false)}
                aria-label="ปิดคิว"
              >
                <X size={20} />
              </button>
            </div>
            <div className="drawer-list">
              {queue.length === 0 ? (
                <div className="empty-hint">ยังไม่มีเพลงในคิว</div>
              ) : (
                queue.map((track, idx) => {
                  const isCurrent = idx === queueIndex;
                  return (
                    <div
                      key={`${track.id}-q-${idx}`}
                      className={`queue-item ${isCurrent ? 'active' : ''}`}
                      onClick={() => playQueueItem(idx)}
                    >
                      <img src={track.thumbnail} alt={track.title} className="recent-thumb" />
                      <div className="recent-meta">
                        <div className="recent-title">{track.title}</div>
                        <div className="recent-artist">{track.artist}</div>
                      </div>
                      {!isCurrent && (
                        <button
                          type="button"
                          className="row-action-btn danger"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveFromQueue(idx);
                          }}
                          aria-label="ลบออกจากคิว"
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Full-Screen Now Playing Sheet */}
      {fullScreenOpen && currentTrack && (
        <div className="fullscreen-player">
          <div className="fs-header">
            <button
              type="button"
              className="icon-btn"
              onClick={() => setFullScreenOpen(false)}
              aria-label="ย่อหน้าต่าง"
            >
              <ChevronDown size={26} />
            </button>
            <div className="fs-header-label">กำลังเล่น</div>
            <button
              type="button"
              className={`icon-btn ${queueDrawerOpen ? 'active-mode' : ''}`}
              onClick={() => setQueueDrawerOpen(true)}
              aria-label="เปิดคิวเพลง"
            >
              <ListMusic size={22} />
            </button>
          </div>

          <div className="fs-body">
            <img src={currentTrack.thumbnail} alt={currentTrack.title} className="fs-artwork" />

            <div className="fs-meta-row">
              <div className="fs-meta">
                <div className="fs-title">{currentTrack.title}</div>
                <div className="fs-artist">{currentTrack.artist}</div>
              </div>
              <button
                type="button"
                className={`icon-btn ${likedIdSet.has(currentTrack.id) ? 'liked' : ''}`}
                onClick={() => toggleLike(currentTrack)}
                aria-label="ถูกใจ"
              >
                <Heart
                  size={24}
                  fill={likedIdSet.has(currentTrack.id) ? 'currentColor' : 'none'}
                />
              </button>
            </div>

            <div className="fs-seek">
              <input
                type="range"
                className="range-slider"
                min={0}
                max={effectiveDuration || 100}
                step={0.5}
                value={currentTrack.isLive ? 100 : Math.min(currentTime, effectiveDuration || 100)}
                disabled={Boolean(currentTrack.isLive)}
                onChange={(e) => handleSeek(Number(e.target.value))}
                style={{
                  background: currentTrack.isLive
                    ? '#f15e6c'
                    : `linear-gradient(to right, #1db954 ${seekPercent}%, #4d4d4d ${seekPercent}%)`,
                }}
              />
              <div className="fs-time-row">
                <span>{currentTrack.isLive ? 'LIVE' : formatDuration(currentTime)}</span>
                <span>{currentTrack.isLive ? 'LIVE' : formatDuration(effectiveDuration)}</span>
              </div>
            </div>

            <div className="fs-controls">
              <button
                type="button"
                className={`icon-btn ${shuffle ? 'active-mode' : ''}`}
                onClick={() => setShuffle((s) => !s)}
                aria-label="สุ่มเพลง"
              >
                <Shuffle size={22} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={handlePrev}
                aria-label="เพลงก่อนหน้า"
              >
                <SkipBack size={28} fill="currentColor" />
              </button>
              <button
                type="button"
                className="play-btn fs-play-btn"
                onClick={handleTogglePlay}
                disabled={loadingTrackId !== null}
                aria-label={isPlaying ? 'หยุดชั่วคราว' : 'เล่น'}
              >
                {loadingTrackId || autoplayLoading ? (
                  <Loader2 size={26} className="spin" />
                ) : isPlaying ? (
                  <Pause size={26} fill="currentColor" />
                ) : (
                  <Play size={26} fill="currentColor" style={{ marginLeft: 3 }} />
                )}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => advanceTrack(false)}
                disabled={!canGoNext || autoplayLoading}
                aria-label="เพลงถัดไป"
              >
                <SkipForward size={28} fill="currentColor" />
              </button>
              <button
                type="button"
                className={`icon-btn ${repeatMode !== 'off' ? 'active-mode' : ''}`}
                onClick={cycleRepeatMode}
                aria-label="เล่นซ้ำ"
              >
                {repeatMode === 'one' ? <Repeat1 size={22} /> : <Repeat size={22} />}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add-to-Playlist Picker Modal */}
      {playlistPickerTrack && (
        <div className="modal-backdrop" onClick={() => setPlaylistPickerTrack(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <h3>เพิ่มลงเพลย์ลิสต์</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPlaylistPickerTrack(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-track-name">{playlistPickerTrack.title}</div>
            {playlists.length === 0 ? (
              <div className="empty-hint">
                ยังไม่มีเพลย์ลิสต์ ไปที่แท็บ "เพลย์ลิสต์" เพื่อสร้างก่อนได้เลยครับ
              </div>
            ) : (
              <div className="picker-list">
                {playlists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    className="picker-item"
                    onClick={() => handleAddTrackToPlaylist(pl.id, playlistPickerTrack)}
                  >
                    <span>{pl.name}</span>
                    <span className="results-count">{pl.tracks.length} เพลง</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && <div className="toast-pill">{toast}</div>}
    </div>
  );
}
