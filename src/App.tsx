import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  AudioLines,
  ChevronDown,
  Heart,
  Home,
  ListMusic,
  Loader2,
  Maximize2,
  Music,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  Repeat1,
  RotateCw,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { SeekBar } from './components/SeekBar';
import { TrackRow } from './components/TrackRow';
import { playbackTimeStore } from './services/playbackTimeStore';
import { createPlayerAdapter, type AudioPlayerAdapter } from './services/player';
import {
  createPlaylistObject,
  loadLikedTracks,
  loadPlaylists,
  loadRecentTracks,
  loadSession,
  saveLikedTracks,
  savePlaylists,
  saveRecentTracks,
  saveSession,
} from './services/storage';
import {
  getAudioStream,
  getRelatedTracks,
  invalidatePoToken,
  searchYouTube,
} from './services/youtube';
import type { Playlist, RepeatMode, Track } from './types';

type ActiveTab = 'search' | 'liked' | 'playlists';

const MAX_BEHIND = 20;
const MAX_AHEAD = 80;
const MAX_PLAYED_HISTORY = 100;
const MAX_CONSECUTIVE_FAILURES = 3;
const STALL_TIMEOUT_MS = 15_000;

const QUICK_SEARCHES = [
  'Three Man Down',
  'Bowkylion',
  'Jeff Satur',
  'Lofi Hip Hop',
  'YOASOBI',
  'The Weeknd',
];

function boundQueue(tracks: Track[], index: number): { queue: Track[]; queueIndex: number } {
  if (tracks.length === 0) return { queue: [], queueIndex: -1 };
  let safeIdx = Math.max(0, Math.min(index, tracks.length - 1));
  let start = 0;
  if (safeIdx > MAX_BEHIND) {
    start = safeIdx - MAX_BEHIND;
    safeIdx -= start;
  }
  const end = Math.min(tracks.length, start + safeIdx + MAX_AHEAD + 1);
  return {
    queue: tracks.slice(start, end),
    queueIndex: safeIdx,
  };
}

export default function App() {
  const initialSession = useMemo(() => loadSession(), []);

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

  // Search & Status
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Track[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );

  // Playback & Decoupled Queue (restored paused from saved session if present)
  const [queue, setQueue] = useState<Track[]>(() => initialSession?.queue ?? []);
  const [queueIndex, setQueueIndex] = useState<number>(() => initialSession?.queueIndex ?? -1);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(() => {
    if (
      initialSession &&
      initialSession.queueIndex >= 0 &&
      initialSession.queueIndex < initialSession.queue.length
    ) {
      return initialSession.queue[initialSession.queueIndex];
    }
    return null;
  });
  const [loadingTrackId, setLoadingTrackId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [volume, setVolume] = useState<number>(() => initialSession?.volume ?? 0.85);
  const [isMuted, setIsMuted] = useState<boolean>(() => initialSession?.isMuted ?? false);
  const [shuffle, setShuffle] = useState<boolean>(() => initialSession?.shuffle ?? false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>(
    () => initialSession?.repeatMode ?? 'off'
  );
  const [loudnessLeveling, setLoudnessLeveling] = useState<boolean>(
    () => initialSession?.loudnessLeveling ?? false
  );
  const [supportsLoudness, setSupportsLoudness] = useState(false);
  const [autoplayLoading, setAutoplayLoading] = useState(false);

  // Overlays
  const [fullScreenOpen, setFullScreenOpen] = useState(false);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);

  // Refs for race-condition prevention, resilience, and zero-rerender time tracking
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const playerRef = useRef<AudioPlayerAdapter | null>(null);
  const loadGenerationRef = useRef(0);
  const playedHistoryRef = useRef<string[]>([]);
  const consecutiveFailuresRef = useRef(0);
  const recoveredTrackIdRef = useRef<string | null>(null);
  const autoSkipTimerRef = useRef<number | null>(null);
  const preResolvedIdRef = useRef<string | null>(null);
  const resumedNeedsLoadRef = useRef<boolean>(Boolean(initialSession && initialSession.queueIndex >= 0));
  const resumePositionRef = useRef<number>(initialSession?.currentTime ?? 0);
  const pausedByOfflineRef = useRef<boolean>(false);

  // Watchdog refs
  const lastProgressValueRef = useRef<number>(0);
  const lastProgressAtRef = useRef<number>(Date.now());

  // State mirror refs for stable callbacks
  const queueRef = useRef<Track[]>(queue);
  const queueIndexRef = useRef<number>(queueIndex);
  const currentTrackRef = useRef<Track | null>(currentTrack);
  const isPlayingRef = useRef<boolean>(isPlaying);
  const shuffleRef = useRef<boolean>(shuffle);
  const repeatModeRef = useRef<RepeatMode>(repeatMode);
  const volumeRef = useRef<number>(volume);
  const isMutedRef = useRef<boolean>(isMuted);
  const loudnessRef = useRef<boolean>(loudnessLeveling);
  const likedTracksRef = useRef<Track[]>(likedTracks);
  const recentTracksRef = useRef<Track[]>(recentTracks);
  const toastTimerRef = useRef<number | null>(null);

  queueRef.current = queue;
  queueIndexRef.current = queueIndex;
  currentTrackRef.current = currentTrack;
  isPlayingRef.current = isPlaying;
  shuffleRef.current = shuffle;
  repeatModeRef.current = repeatMode;
  volumeRef.current = volume;
  isMutedRef.current = isMuted;
  loudnessRef.current = loudnessLeveling;
  likedTracksRef.current = likedTracks;
  recentTracksRef.current = recentTracks;

  const likedIdSet = useMemo(() => new Set(likedTracks.map((t) => t.id)), [likedTracks]);
  const selectedPlaylist = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) ?? null,
    [playlists, selectedPlaylistId]
  );

  // Restore saved playback position into external time store on mount
  useEffect(() => {
    if (initialSession && initialSession.queueIndex >= 0) {
      const t = initialSession.queue[initialSession.queueIndex];
      playbackTimeStore.reset(t?.duration || 0, initialSession.currentTime || 0);
    }
  }, [initialSession]);

  // Persist libraries
  useEffect(() => {
    saveRecentTracks(recentTracks);
  }, [recentTracks]);

  useEffect(() => {
    saveLikedTracks(likedTracks);
  }, [likedTracks]);

  useEffect(() => {
    savePlaylists(playlists);
  }, [playlists]);

  // Sync Electron powerSaveBlocker with active playback
  useEffect(() => {
    window.kaoBridge?.setPlaybackActive?.(isPlaying).catch(() => {});
  }, [isPlaying]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const recordPlayedId = useCallback((videoId: string) => {
    const list = playedHistoryRef.current.filter((id) => id !== videoId);
    list.push(videoId);
    if (list.length > MAX_PLAYED_HISTORY) {
      list.splice(0, list.length - MAX_PLAYED_HISTORY);
    }
    playedHistoryRef.current = list;
  }, []);

  const clearAutoSkipTimer = useCallback(() => {
    if (autoSkipTimerRef.current) {
      window.clearTimeout(autoSkipTimerRef.current);
      autoSkipTimerRef.current = null;
    }
  }, []);

  const persistCurrentSession = useCallback(() => {
    const { currentTime } = playbackTimeStore.getSnapshot();
    saveSession({
      queue: queueRef.current,
      queueIndex: queueIndexRef.current,
      currentTime,
      volume: volumeRef.current,
      isMuted: isMutedRef.current,
      shuffle: shuffleRef.current,
      repeatMode: repeatModeRef.current,
      loudnessLeveling: loudnessRef.current,
    });
  }, []);

  // Debounced session persistence every 5s + on beforeunload / visibilitychange
  useEffect(() => {
    const interval = window.setInterval(persistCurrentSession, 5000);
    const onHide = () => {
      if (document.visibilityState === 'hidden') persistCurrentSession();
    };
    window.addEventListener('beforeunload', persistCurrentSession);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('beforeunload', persistCurrentSession);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [persistCurrentSession]);

  // Stable callback ref so MediaSession / NativeAudio / Tray listeners never re-register
  const transportRef = useRef({
    onEnded: () => {},
    onNext: () => {},
    onPrev: () => {},
    onTogglePlay: () => {},
    onPlaybackError: (_msg: string) => {},
    onTimeTick: (_time: number, _dur: number) => {},
  });

  // Initialize unified player adapter ONCE
  useEffect(() => {
    const adapter = createPlayerAdapter({
      onStateChange: (state) => {
        setIsPlaying(state.isPlaying);
        if (typeof state.currentTime === 'number' || typeof state.duration === 'number') {
          const prev = playbackTimeStore.getSnapshot();
          playbackTimeStore.setTime(
            state.currentTime ?? prev.currentTime,
            state.duration ?? prev.duration
          );
        }
        if (state.isPlaying) {
          lastProgressAtRef.current = Date.now();
        }
      },
      onTimeUpdate: (time, dur) => {
        playbackTimeStore.setTime(time, dur);
        transportRef.current.onTimeTick(time, dur);
      },
      onEnded: () => transportRef.current.onEnded(),
      onNextRequested: () => transportRef.current.onNext(),
      onPrevRequested: () => transportRef.current.onPrev(),
      onError: (message) => transportRef.current.onPlaybackError(message),
    });

    playerRef.current = adapter;
    setSupportsLoudness(adapter.supportsLoudnessLeveling);
    adapter.setVolume(isMutedRef.current ? 0 : volumeRef.current).catch(() => {});
    adapter.setLoudnessLeveling(loudnessRef.current);

    return () => {
      clearAutoSkipTimer();
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      adapter.destroy();
      playerRef.current = null;
    };
  }, [clearAutoSkipTimer]);

  // Sync audio volume & loudness leveling
  useEffect(() => {
    playerRef.current?.setVolume(isMuted ? 0 : volume).catch(() => {});
  }, [volume, isMuted]);

  useEffect(() => {
    playerRef.current?.setLoudnessLeveling(loudnessLeveling);
  }, [loudnessLeveling]);

  // Electron System Tray commands
  useEffect(() => {
    const unsubscribe = window.kaoBridge?.onTrayCommand?.((cmd) => {
      if (cmd === 'toggle-play') {
        transportRef.current.onTogglePlay();
      } else if (cmd === 'next') {
        transportRef.current.onNext();
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  const startTrackPlayback = useCallback(
    async (
      track: Track,
      opts?: { resumeAt?: number; isRecovery?: boolean }
    ) => {
      const player = playerRef.current;
      if (!player) return;

      clearAutoSkipTimer();
      resumedNeedsLoadRef.current = false;

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        pausedByOfflineRef.current = true;
        setIsOffline(true);
        setIsPlaying(false);
        setLoadingTrackId(null);
        setCurrentTrack(track);
        setError('ออฟไลน์ — กำลังรอการเชื่อมต่อ...');
        return;
      }

      const generation = ++loadGenerationRef.current;
      const resumeAt = opts?.resumeAt && opts.resumeAt > 0.5 ? opts.resumeAt : 0;

      setError(null);
      setLoadingTrackId(track.id);
      setCurrentTrack(track);
      playbackTimeStore.reset(track.isLive ? 0 : track.duration || 0, resumeAt);
      lastProgressValueRef.current = resumeAt;
      lastProgressAtRef.current = Date.now();
      preResolvedIdRef.current = null;

      if (!opts?.isRecovery) {
        recoveredTrackIdRef.current = null;
      }

      try {
        const stream = await getAudioStream(track.id);
        if (generation !== loadGenerationRef.current) return;

        await player.loadAndPlay(track, stream, resumeAt);
        if (generation !== loadGenerationRef.current) return;

        pausedByOfflineRef.current = false;
        recordPlayedId(track.id);
        setRecentTracks((prev) => {
          const filtered = prev.filter((t) => t.id !== track.id);
          return [track, ...filtered].slice(0, 20);
        });
      } catch (err) {
        if (generation !== loadGenerationRef.current) return;
        const msg = err instanceof Error ? err.message : 'Unknown error';
        transportRef.current.onPlaybackError(`เล่นเพลง "${track.title}" ไม่ได้: ${msg}`);
      } finally {
        if (generation === loadGenerationRef.current) {
          setLoadingTrackId(null);
        }
      }
    },
    [clearAutoSkipTimer, recordPlayedId]
  );

  const advanceTrack = useCallback(
    async (isAutoEnd: boolean) => {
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

      // Shuffle mode: pick another non-live track in queue
      if (isShuffle && q.length > 1) {
        let nextIdx = idx;
        for (let tries = 0; tries < 8; tries++) {
          const candidate = Math.floor(Math.random() * q.length);
          if (candidate !== idx && !q[candidate]?.isLive) {
            nextIdx = candidate;
            break;
          }
        }
        if (nextIdx !== idx) {
          const bounded = boundQueue(q, nextIdx);
          setQueue(bounded.queue);
          setQueueIndex(bounded.queueIndex);
          await startTrackPlayback(bounded.queue[bounded.queueIndex]);
          return;
        }
      }

      // Find next non-live track in queue
      for (let i = idx + 1; i < q.length; i++) {
        if (q[i]?.isLive) continue;
        const bounded = boundQueue(q, i);
        setQueue(bounded.queue);
        setQueueIndex(bounded.queueIndex);
        await startTrackPlayback(bounded.queue[bounded.queueIndex]);
        return;
      }

      // Repeat All wraps back to first non-live track
      if (mode === 'all' && q.length > 0) {
        const firstPlayable = q.findIndex((t) => !t.isLive);
        if (firstPlayable >= 0) {
          const bounded = boundQueue(q, firstPlayable);
          setQueue(bounded.queue);
          setQueueIndex(bounded.queueIndex);
          await startTrackPlayback(bounded.queue[bounded.queueIndex]);
          return;
        }
      }

      // Autoplay via YouTube /youtubei/v1/next when at end of queue and repeat is off
      if (mode === 'off') {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          pausedByOfflineRef.current = true;
          setIsOffline(true);
          setError('ออฟไลน์ — กำลังรอการเชื่อมต่อ...');
          return;
        }

        setAutoplayLoading(true);
        try {
          const playedSet = new Set(playedHistoryRef.current);
          const existingIds = new Set(q.map((t) => t.id));
          let fresh: Track[] = [];

          try {
            const related = await getRelatedTracks(current.id);
            fresh = related.filter(
              (t) => !playedSet.has(t.id) && !existingIds.has(t.id) && !t.isLive
            );
          } catch {
            fresh = [];
          }

          // Fallback to shuffled likedTracks + recentTracks so Autoplay never dries up
          if (fresh.length === 0) {
            const poolMap = new Map<string, Track>();
            for (const t of [...likedTracksRef.current, ...recentTracksRef.current]) {
              if (t.id !== current.id && !t.isLive && !poolMap.has(t.id)) {
                poolMap.set(t.id, t);
              }
            }
            const pool = Array.from(poolMap.values());
            for (let i = pool.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [pool[i], pool[j]] = [pool[j], pool[i]];
            }
            fresh = pool.slice(0, 10);
          }

          if (fresh.length > 0) {
            const merged = [...q, ...fresh];
            const nextIdx = q.length;
            const bounded = boundQueue(merged, nextIdx);
            setQueue(bounded.queue);
            setQueueIndex(bounded.queueIndex);
            await startTrackPlayback(bounded.queue[bounded.queueIndex]);
          }
        } finally {
          setAutoplayLoading(false);
        }
      }
    },
    [startTrackPlayback]
  );

  const handlePrev = useCallback(() => {
    const player = playerRef.current;
    const current = currentTrackRef.current;
    const { currentTime } = playbackTimeStore.getSnapshot();
    if (player && current && !current.isLive && currentTime > 3) {
      player.seekTo(0).catch(() => {});
      playbackTimeStore.setTime(0);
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
  }, [startTrackPlayback]);

  const handleTogglePlay = useCallback(() => {
    const player = playerRef.current;
    const current = currentTrackRef.current;
    if (!player || !current) return;

    consecutiveFailuresRef.current = 0;

    // First Play after restoring a saved session: load stream and seek to saved timestamp
    if (resumedNeedsLoadRef.current) {
      startTrackPlayback(current, { resumeAt: resumePositionRef.current });
      return;
    }

    if (isPlayingRef.current) {
      player.pause().catch(() => {});
    } else {
      player.play().catch(() => {
        startTrackPlayback(current, { resumeAt: playbackTimeStore.getSnapshot().currentTime });
      });
    }
  }, [startTrackPlayback]);

  const handlePlaybackError = useCallback(
    (message: string) => {
      setIsPlaying(false);
      setLoadingTrackId(null);

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        pausedByOfflineRef.current = true;
        setIsOffline(true);
        setError('ออฟไลน์ — กำลังรอการเชื่อมต่อ...');
        return;
      }

      const current = currentTrackRef.current;
      const { currentTime } = playbackTimeStore.getSnapshot();

      // Mid-track Auto-Recover (max 1 attempt per track)
      if (
        current &&
        !current.isLive &&
        currentTime > 2 &&
        recoveredTrackIdRef.current !== current.id
      ) {
        recoveredTrackIdRef.current = current.id;
        if (Capacitor.getPlatform() === 'android') {
          invalidatePoToken();
        }
        showToast('สตรีมสะดุด — กำลังกู้คืนเพลงให้อัตโนมัติ...');
        startTrackPlayback(current, { resumeAt: currentTime, isRecovery: true });
        return;
      }

      // Auto-Skip with 3-consecutive-failures circuit breaker
      consecutiveFailuresRef.current += 1;
      if (consecutiveFailuresRef.current < MAX_CONSECUTIVE_FAILURES) {
        setError(message);
        showToast(
          `ข้ามเพลงที่เล่นไม่ได้ (${consecutiveFailuresRef.current}/${MAX_CONSECUTIVE_FAILURES})...`
        );
        const genAtFailure = loadGenerationRef.current;
        clearAutoSkipTimer();
        autoSkipTimerRef.current = window.setTimeout(() => {
          if (genAtFailure !== loadGenerationRef.current) return;
          advanceTrack(false);
        }, 1500);
      } else {
        setError(
          `หยุดเล่นชั่วคราวหลังเกิดข้อผิดพลาดติดกัน ${MAX_CONSECUTIVE_FAILURES} ครั้ง: ${message}`
        );
      }
    },
    [advanceTrack, clearAutoSkipTimer, showToast, startTrackPlayback]
  );

  // Time tick handler: reset failure counter after 3s clean playback, update watchdog, and pre-resolve next track at 80%
  const handleTimeTick = useCallback((time: number, dur: number) => {
    if (time > lastProgressValueRef.current + 0.15) {
      lastProgressValueRef.current = time;
      lastProgressAtRef.current = Date.now();
    }

    if (time > 3 && consecutiveFailuresRef.current > 0) {
      consecutiveFailuresRef.current = 0;
    }

    const current = currentTrackRef.current;
    if (!current || current.isLive || repeatModeRef.current === 'one') return;

    const effectiveDur = dur || current.duration || 0;
    if (effectiveDur > 15 && (time / effectiveDur >= 0.8 || effectiveDur - time <= 20)) {
      const q = queueRef.current;
      const idx = queueIndexRef.current;
      const nextTrack = idx >= 0 && idx + 1 < q.length ? q[idx + 1] : null;
      if (nextTrack && !nextTrack.isLive && preResolvedIdRef.current !== nextTrack.id) {
        preResolvedIdRef.current = nextTrack.id;
        getAudioStream(nextTrack.id).catch(() => {});
      }
    }
  }, []);

  transportRef.current = {
    onEnded: () => {
      advanceTrack(true);
    },
    onNext: () => {
      consecutiveFailuresRef.current = 0;
      advanceTrack(false);
    },
    onPrev: () => {
      consecutiveFailuresRef.current = 0;
      handlePrev();
    },
    onTogglePlay: handleTogglePlay,
    onPlaybackError: handlePlaybackError,
    onTimeTick: handleTimeTick,
  };

  // Online / Offline gate listeners
  useEffect(() => {
    const onOffline = () => {
      setIsOffline(true);
      clearAutoSkipTimer();
      if (isPlayingRef.current) {
        pausedByOfflineRef.current = true;
      }
      setError('ออฟไลน์ — กำลังรอการเชื่อมต่อ...');
    };

    const onOnline = () => {
      setIsOffline(false);
      consecutiveFailuresRef.current = 0;
      setError(null);
      const current = currentTrackRef.current;
      if (current && (pausedByOfflineRef.current || !isPlayingRef.current)) {
        pausedByOfflineRef.current = false;
        showToast('กลับมาออนไลน์แล้ว — กำลังเล่นต่อ...');
        startTrackPlayback(current, {
          resumeAt: playbackTimeStore.getSnapshot().currentTime,
          isRecovery: true,
        });
      }
    };

    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [clearAutoSkipTimer, showToast, startTrackPlayback]);

  // 15-Second Stall Watchdog (runs every 3s while playing non-live tracks)
  useEffect(() => {
    if (!isPlaying || currentTrack?.isLive) return;
    lastProgressAtRef.current = Date.now();
    lastProgressValueRef.current = playbackTimeStore.getSnapshot().currentTime;

    const timer = window.setInterval(() => {
      if (!isPlayingRef.current || currentTrackRef.current?.isLive) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;

      const { currentTime } = playbackTimeStore.getSnapshot();
      if (currentTime > lastProgressValueRef.current + 0.15) {
        lastProgressValueRef.current = currentTime;
        lastProgressAtRef.current = Date.now();
        return;
      }

      if (Date.now() - lastProgressAtRef.current >= STALL_TIMEOUT_MS) {
        lastProgressAtRef.current = Date.now();
        handlePlaybackError('สตรีมค้างเกิน 15 วินาที');
      }
    }, 3000);

    return () => window.clearInterval(timer);
  }, [isPlaying, currentTrack, handlePlaybackError]);

  // Safe Desktop Keyboard Shortcuts (ignored inside inputs/textareas/contenteditable)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setActiveTab('search');
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (isEditable) return;

      if (e.code === 'Space') {
        e.preventDefault();
        transportRef.current.onTogglePlay();
      } else if (e.key === 'ArrowRight' && currentTrackRef.current && !currentTrackRef.current.isLive) {
        e.preventDefault();
        const { currentTime, duration } = playbackTimeStore.getSnapshot();
        const next = Math.min(duration || currentTime + 5, currentTime + 5);
        playbackTimeStore.setTime(next);
        playerRef.current?.seekTo(next).catch(() => {});
      } else if (e.key === 'ArrowLeft' && currentTrackRef.current && !currentTrackRef.current.isLive) {
        e.preventDefault();
        const { currentTime } = playbackTimeStore.getSnapshot();
        const prev = Math.max(0, currentTime - 5);
        playbackTimeStore.setTime(prev);
        playerRef.current?.seekTo(prev).catch(() => {});
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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

  const playTrackFromList = useCallback(
    async (track: Track, sourceList: Track[]) => {
      const player = playerRef.current;
      if (!player) return;

      consecutiveFailuresRef.current = 0;

      if (currentTrackRef.current?.id === track.id && !resumedNeedsLoadRef.current) {
        if (isPlayingRef.current) {
          await player.pause().catch(() => {});
        } else {
          await player.play().catch(() => {});
        }
        return;
      }

      const snapshot = sourceList.length > 0 ? [...sourceList] : [track];
      let idx = snapshot.findIndex((t) => t.id === track.id);
      if (idx === -1) {
        snapshot.unshift(track);
        idx = 0;
      }

      const bounded = boundQueue(snapshot, idx);
      setQueue(bounded.queue);
      setQueueIndex(bounded.queueIndex);
      await startTrackPlayback(bounded.queue[bounded.queueIndex]);
    },
    [startTrackPlayback]
  );

  const playQueueItem = useCallback(
    async (index: number) => {
      const q = queueRef.current;
      if (index < 0 || index >= q.length) return;
      consecutiveFailuresRef.current = 0;
      const bounded = boundQueue(q, index);
      setQueue(bounded.queue);
      setQueueIndex(bounded.queueIndex);
      await startTrackPlayback(bounded.queue[bounded.queueIndex]);
    },
    [startTrackPlayback]
  );

  const handlePlayNext = useCallback(
    (track: Track) => {
      setQueue((prev) => {
        if (prev.length === 0 || queueIndexRef.current < 0) {
          return [track];
        }
        const next = [...prev];
        const insertAt = Math.min(queueIndexRef.current + 1, next.length);
        next.splice(insertAt, 0, track);
        return boundQueue(next, queueIndexRef.current).queue;
      });
      showToast(`เพิ่ม "${track.title}" เป็นเพลงถัดไป`);
    },
    [showToast]
  );

  const handleAddToQueue = useCallback(
    (track: Track) => {
      setQueue((prev) => boundQueue([...prev, track], Math.max(0, queueIndexRef.current)).queue);
      showToast(`เพิ่ม "${track.title}" ลงคิวแล้ว`);
    },
    [showToast]
  );

  const handleRemoveFromQueue = useCallback(
    (index: number) => {
      if (index === queueIndexRef.current) return;
      setQueue((prev) => prev.filter((_, i) => i !== index));
      if (index < queueIndexRef.current) {
        setQueueIndex((idx) => Math.max(0, idx - 1));
      }
    },
    []
  );

  const handleSeek = useCallback((value: number) => {
    const player = playerRef.current;
    if (!player || currentTrackRef.current?.isLive) return;
    playbackTimeStore.setTime(value);
    lastProgressValueRef.current = value;
    lastProgressAtRef.current = Date.now();
    if (resumedNeedsLoadRef.current) {
      resumePositionRef.current = value;
      return;
    }
    player.seekTo(value).catch(() => {});
  }, []);

  const cycleRepeatMode = useCallback(() => {
    setRepeatMode((prev) => (prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'));
  }, []);

  const toggleLike = useCallback(
    (track: Track) => {
      setLikedTracks((prev) => {
        const exists = prev.some((t) => t.id === track.id);
        if (exists) {
          showToast('ลบออกจากเพลงที่ถูกใจ');
          return prev.filter((t) => t.id !== track.id);
        }
        showToast('เพิ่มในเพลงที่ถูกใจแล้ว');
        return [track, ...prev];
      });
    },
    [showToast]
  );

  const handleCreatePlaylist = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newPlaylistName.trim();
    if (!name) return;
    const pl = createPlaylistObject(name);
    setPlaylists((prev) => [pl, ...prev]);
    setNewPlaylistName('');
    setSelectedPlaylistId(pl.id);
    showToast(`สร้างเพลย์ลิสต์ "${pl.name}" แล้ว`);
  };

  const handleRenamePlaylist = (playlistId: string) => {
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    setPlaylists((prev) =>
      prev.map((p) => (p.id === playlistId ? { ...p, name: trimmed } : p))
    );
    setRenamingPlaylistId(null);
    setRenameValue('');
    showToast('เปลี่ยนชื่อเพลย์ลิสต์แล้ว');
  };

  const handleDeletePlaylist = (playlistId: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== playlistId));
    if (selectedPlaylistId === playlistId) {
      setSelectedPlaylistId(null);
    }
    showToast('ลบเพลย์ลิสต์แล้ว');
  };

  const handleAddTrackToPlaylist = (playlistId: string, track: Track) => {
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
  };

  const handleRemoveTrackFromPlaylist = useCallback((playlistId: string, trackId: string) => {
    setPlaylists((prev) =>
      prev.map((p) =>
        p.id === playlistId
          ? { ...p, tracks: p.tracks.filter((t) => t.id !== trackId) }
          : p
      )
    );
  }, []);

  const handleManualRetry = useCallback(() => {
    const current = currentTrackRef.current;
    if (!current) return;
    consecutiveFailuresRef.current = 0;
    recoveredTrackIdRef.current = null;
    startTrackPlayback(current, { resumeAt: playbackTimeStore.getSnapshot().currentTime });
  }, [startTrackPlayback]);

  const canGoNext =
    Boolean(currentTrack) &&
    (queueIndex + 1 < queue.length || repeatMode === 'all' || repeatMode === 'off' || shuffle);

  function renderTrackList(tracks: Track[], options?: { playlistId?: string }) {
    return (
      <div className="track-list">
        {tracks.map((track, idx) => (
          <TrackRow
            key={`${track.id}-${idx}`}
            track={track}
            index={idx}
            active={currentTrack?.id === track.id}
            isPlaying={isPlaying}
            loading={loadingTrackId === track.id}
            liked={likedIdSet.has(track.id)}
            playlistId={options?.playlistId}
            onPlay={(t) => playTrackFromList(t, tracks)}
            onToggleLike={toggleLike}
            onPlayNext={handlePlayNext}
            onAddToQueue={handleAddToQueue}
            onOpenPlaylistPicker={setPlaylistPickerTrack}
            onRemoveFromPlaylist={handleRemoveTrackFromPlaylist}
          />
        ))}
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
              ref={searchInputRef}
              type="text"
              className="search-input"
              placeholder="ค้นหาเพลง, ศิลปิน จาก YouTube... (Ctrl+K)"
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
          {isOffline && (
            <div className="status-banner offline-banner">
              <span className="banner-inline">
                <WifiOff size={16} /> ออฟไลน์ — กำลังรอการเชื่อมต่อ...
              </span>
            </div>
          )}

          {error && !isOffline && (
            <div className="status-banner">
              <span>{error}</span>
              <div className="banner-actions">
                {currentTrack && (
                  <button
                    type="button"
                    className="banner-retry-btn"
                    onClick={handleManualRetry}
                  >
                    <RotateCw size={13} /> ลองใหม่
                  </button>
                )}
                <button
                  type="button"
                  className="banner-close"
                  onClick={() => setError(null)}
                  aria-label="ปิดข้อความแจ้งเตือน"
                >
                  <X size={15} />
                </button>
              </div>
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

      {/* Bottom Player Bar */}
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
              onClick={() => {
                consecutiveFailuresRef.current = 0;
                advanceTrack(false);
              }}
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

          <SeekBar
            disabled={!currentTrack}
            isLive={Boolean(currentTrack?.isLive)}
            fallbackDuration={currentTrack?.duration || 0}
            variant="bar"
            onSeek={handleSeek}
          />
        </div>

        <div className="volume-controls">
          {supportsLoudness && (
            <button
              type="button"
              className={`icon-btn ${loudnessLeveling ? 'active-mode' : ''}`}
              onClick={() => {
                setLoudnessLeveling((v) => {
                  const next = !v;
                  showToast(
                    next
                      ? 'เปิดปรับความดังอัตโนมัติ (Loudness Leveling)'
                      : 'ปิดปรับความดังอัตโนมัติ'
                  );
                  return next;
                });
              }}
              aria-label="ปรับความดังอัตโนมัติ"
              title="ปรับความดังเสียงให้สม่ำเสมอ (Loudness Leveling)"
            >
              <AudioLines size={17} />
            </button>
          )}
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

            <SeekBar
              disabled={false}
              isLive={Boolean(currentTrack.isLive)}
              fallbackDuration={currentTrack.duration || 0}
              variant="fullscreen"
              onSeek={handleSeek}
            />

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
                onClick={() => {
                  consecutiveFailuresRef.current = 0;
                  advanceTrack(false);
                }}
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
