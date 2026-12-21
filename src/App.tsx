import { useEffect, useRef, useState } from 'react';
import {
  Loader2,
  Music,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { formatDuration, getAudioStream, searchYouTube } from './services/youtube';
import type { Track } from './types';

const RECENT_STORAGE_KEY = 'kao_stream_recent_tracks';

const QUICK_SEARCHES = [
  'Three Man Down',
  'Bowkylion',
  'Jeff Satur',
  'Lofi Hip Hop',
  'YOASOBI',
  'The Weeknd',
];

function loadRecentTracks(): Track[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 15) : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [recentTracks, setRecentTracks] = useState<Track[]>(loadRecentTracks);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [loadingTrackId, setLoadingTrackId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.85);
  const [isMuted, setIsMuted] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Save recent tracks
  useEffect(() => {
    try {
      localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(recentTracks));
    } catch {
      // ignore storage errors
    }
  }, [recentTracks]);

  // Sync audio volume
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  const activeList = results.length > 0 ? results : recentTracks;
  const currentIndex = currentTrack
    ? activeList.findIndex((t) => t.id === currentTrack.id)
    : -1;

  async function runSearch(searchTerm: string) {
    const trimmed = searchTerm.trim();
    if (!trimmed) return;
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

  async function playTrack(track: Track) {
    const audio = audioRef.current;
    if (!audio) return;

    // Toggle if clicking the already-loaded track
    if (currentTrack?.id === track.id && audio.src) {
      if (isPlaying) {
        audio.pause();
      } else {
        await audio.play().catch(() => {});
      }
      return;
    }

    setError(null);
    setLoadingTrackId(track.id);
    setCurrentTrack(track);
    setCurrentTime(0);
    setDuration(track.duration || 0);

    try {
      const stream = await getAudioStream(track.id);
      audio.src = stream.url;
      audio.load();
      await audio.play();

      setRecentTracks((prev) => {
        const filtered = prev.filter((t) => t.id !== track.id);
        return [track, ...filtered].slice(0, 15);
      });

      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title,
          artist: track.artist,
          artwork: [{ src: track.thumbnail, sizes: '480x360', type: 'image/jpeg' }],
        });
      }
    } catch (err) {
      setIsPlaying(false);
      setError(
        `เล่นเพลง "${track.title}" ไม่ได้: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`
      );
    } finally {
      setLoadingTrackId(null);
    }
  }

  function handleTogglePlay() {
    const audio = audioRef.current;
    if (!audio || !currentTrack) return;
    if (isPlaying) {
      audio.pause();
    } else {
      audio.play().catch(() => {});
    }
  }

  function handlePrev() {
    const audio = audioRef.current;
    if (audio && audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    if (currentIndex > 0) {
      playTrack(activeList[currentIndex - 1]);
    }
  }

  function handleNext() {
    if (currentIndex >= 0 && currentIndex + 1 < activeList.length) {
      playTrack(activeList[currentIndex + 1]);
    }
  }

  // MediaSession hardware/notification controls
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.setActionHandler('play', () => audioRef.current?.play());
    navigator.mediaSession.setActionHandler('pause', () => audioRef.current?.pause());
    navigator.mediaSession.setActionHandler('previoustrack', handlePrev);
    navigator.mediaSession.setActionHandler('nexttrack', handleNext);
  });

  function handleSeek(value: number) {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = value;
    setCurrentTime(value);
  }

  const effectiveDuration = duration || currentTrack?.duration || 0;
  const seekPercent =
    effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;

  return (
    <div className="app-shell">
      <audio
        ref={audioRef}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onEnded={handleNext}
        onError={() => {
          setIsPlaying(false);
          setLoadingTrackId(null);
        }}
      />

      {/* Left Sidebar */}
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Music size={18} strokeWidth={2.5} />
          </div>
          <div>
            <div className="brand-title">Kao Stream</div>
            <div className="brand-sub">YouTube Audio • No Ads</div>
          </div>
        </div>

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
                    className={`recent-item ${active ? 'active' : ''}`}
                    onClick={() => playTrack(track)}
                  >
                    <img
                      src={track.thumbnail}
                      alt={track.title}
                      className="recent-thumb"
                    />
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

      {/* Main View */}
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
          {error && <div className="status-banner">{error}</div>}

          {searching ? (
            <div className="loading-state">
              <Loader2 size={22} className="spin" />
              <span>กำลังค้นหาบน YouTube...</span>
            </div>
          ) : results.length > 0 ? (
            <>
              <div className="results-header">
                <h2>ผลการค้นหา</h2>
                <span className="results-count">{results.length} เพลง</span>
              </div>
              <div className="track-list">
                {results.map((track, idx) => {
                  const active = currentTrack?.id === track.id;
                  const loading = loadingTrackId === track.id;
                  return (
                    <button
                      key={track.id}
                      className={`track-row ${active ? 'active' : ''}`}
                      onClick={() => playTrack(track)}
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
                        <div className="track-title">{track.title}</div>
                        <div className="track-artist">{track.artist}</div>
                      </div>
                      <span className="track-duration">{track.durationText}</span>
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="hero-empty">
              <h1>อยากฟังเพลงอะไรวันนี้?</h1>
              <p>ค้นหาเพลงจาก YouTube แล้วฟังแบบไม่มีโฆษณาได้เลย</p>
              <div className="chip-row">
                {QUICK_SEARCHES.map((term) => (
                  <button
                    key={term}
                    className="chip"
                    onClick={() => runSearch(term)}
                  >
                    {term}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Bottom Player Bar */}
      <footer className="player-bar">
        <div className="now-playing">
          {currentTrack ? (
            <>
              <img
                src={currentTrack.thumbnail}
                alt={currentTrack.title}
                className="now-thumb"
              />
              <div className="now-meta">
                <div className="now-title">{currentTrack.title}</div>
                <div className="now-artist">{currentTrack.artist}</div>
              </div>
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
              className="icon-btn"
              onClick={handlePrev}
              disabled={!currentTrack}
              aria-label="เพลงก่อนหน้า"
            >
              <SkipBack size={20} fill="currentColor" />
            </button>
            <button
              className="play-btn"
              onClick={handleTogglePlay}
              disabled={!currentTrack || loadingTrackId !== null}
              aria-label={isPlaying ? 'หยุดชั่วคราว' : 'เล่น'}
            >
              {loadingTrackId ? (
                <Loader2 size={18} className="spin" />
              ) : isPlaying ? (
                <Pause size={18} fill="currentColor" />
              ) : (
                <Play size={18} fill="currentColor" style={{ marginLeft: 2 }} />
              )}
            </button>
            <button
              className="icon-btn"
              onClick={handleNext}
              disabled={
                !currentTrack ||
                currentIndex < 0 ||
                currentIndex + 1 >= activeList.length
              }
              aria-label="เพลงถัดไป"
            >
              <SkipForward size={20} fill="currentColor" />
            </button>
          </div>

          <div className="seek-row">
            <span className="time-label">{formatDuration(currentTime)}</span>
            <input
              type="range"
              className="range-slider"
              min={0}
              max={effectiveDuration || 100}
              step={0.5}
              value={Math.min(currentTime, effectiveDuration || 100)}
              disabled={!currentTrack}
              onChange={(e) => handleSeek(Number(e.target.value))}
              style={{
                background: `linear-gradient(to right, #1db954 ${seekPercent}%, #4d4d4d ${seekPercent}%)`,
              }}
            />
            <span className="time-label">{formatDuration(effectiveDuration)}</span>
          </div>
        </div>

        <div className="volume-controls">
          <button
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
        </div>
      </footer>
    </div>
  );
}
