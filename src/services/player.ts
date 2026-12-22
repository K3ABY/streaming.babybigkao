import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { StreamResult, Track } from '../types';

export interface PlayerCallbacks {
  onStateChange: (state: {
    isPlaying: boolean;
    isBuffering: boolean;
    currentTime?: number;
    duration?: number;
  }) => void;
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onEnded: () => void;
  onNextRequested: () => void;
  onPrevRequested: () => void;
  onError: (message: string) => void;
}

export interface AudioPlayerAdapter {
  supportsLoudnessLeveling: boolean;
  loadAndPlay: (track: Track, stream: StreamResult, startAtSeconds?: number) => Promise<void>;
  play: () => Promise<void>;
  pause: () => Promise<void>;
  seekTo: (seconds: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  setLoudnessLeveling: (enabled: boolean) => void;
  stop: () => Promise<void>;
  destroy: () => void;
}

interface NativeAudioPluginInterface {
  loadAndPlay(options: {
    id: string;
    title: string;
    artist: string;
    artwork: string;
    url: string;
    userAgent?: string;
    mimeType?: string;
    duration?: number;
    contentLength?: number;
  }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seekTo(options: { position: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  stop(): Promise<void>;
  addListener(
    eventName: 'stateChange',
    listenerFunc: (data: {
      isPlaying: boolean;
      isBuffering: boolean;
      currentTime: number;
      duration: number;
    }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'timeUpdate',
    listenerFunc: (data: { currentTime: number; duration: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(eventName: 'ended', listenerFunc: () => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nextRequested', listenerFunc: () => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'prevRequested', listenerFunc: () => void): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'error',
    listenerFunc: (data: { message: string }) => void
  ): Promise<PluginListenerHandle>;
}

const NativeAudio = registerPlugin<NativeAudioPluginInterface>('NativeAudio');

function createNativePlayerAdapter(callbacks: PlayerCallbacks): AudioPlayerAdapter {
  const handles: Promise<PluginListenerHandle>[] = [
    NativeAudio.addListener('stateChange', (data) => {
      callbacks.onStateChange({
        isPlaying: data.isPlaying,
        isBuffering: data.isBuffering,
        currentTime: data.currentTime,
        duration: data.duration,
      });
    }),
    NativeAudio.addListener('timeUpdate', (data) => {
      callbacks.onTimeUpdate(data.currentTime, data.duration);
    }),
    NativeAudio.addListener('ended', () => {
      callbacks.onEnded();
    }),
    NativeAudio.addListener('nextRequested', () => {
      callbacks.onNextRequested();
    }),
    NativeAudio.addListener('prevRequested', () => {
      callbacks.onPrevRequested();
    }),
    NativeAudio.addListener('error', (data) => {
      callbacks.onError(data.message || 'Native audio playback error');
    }),
  ];

  return {
    supportsLoudnessLeveling: false,
    async loadAndPlay(track, stream, startAtSeconds) {
      await NativeAudio.loadAndPlay({
        id: track.id,
        title: track.title,
        artist: track.artist,
        artwork: track.thumbnail,
        url: stream.url,
        userAgent: stream.userAgent,
        mimeType: stream.mimeType,
        duration: stream.duration || track.duration || 0,
        contentLength: stream.contentLength || -1,
      });
      if (startAtSeconds && startAtSeconds > 0.5) {
        await NativeAudio.seekTo({ position: startAtSeconds }).catch(() => {});
      }
    },
    async play() {
      await NativeAudio.play();
    },
    async pause() {
      await NativeAudio.pause();
    },
    async seekTo(seconds) {
      await NativeAudio.seekTo({ position: Math.max(0, seconds) });
    },
    async setVolume(volume) {
      await NativeAudio.setVolume({ volume: Math.max(0, Math.min(1, volume)) });
    },
    setLoudnessLeveling() {
      // Not applicable on Media3 native adapter
    },
    async stop() {
      await NativeAudio.stop();
    },
    destroy() {
      for (const h of handles) {
        h.then((listener) => listener.remove()).catch(() => {});
      }
    },
  };
}

function createHtmlAudioAdapter(callbacks: PlayerCallbacks): AudioPlayerAdapter {
  const audio = new Audio();
  // Must be set before assigning src so Web Audio DynamicsCompressor works cleanly with CORS headers
  audio.crossOrigin = 'anonymous';
  audio.preload = 'auto';

  let loudnessEnabled = false;
  let routedLoudness: boolean | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaElementAudioSourceNode | null = null;
  let compressorNode: DynamicsCompressorNode | null = null;
  let makeupGainNode: GainNode | null = null;
  let webAudioFailed = false;
  let pendingSeekSeconds: number | null = null;

  function ensureWebAudioGraph(): boolean {
    if (webAudioFailed) return false;
    if (audioCtx && sourceNode && compressorNode && makeupGainNode) {
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return true;
    }
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) {
        webAudioFailed = true;
        return false;
      }
      audioCtx = new Ctx();
      sourceNode = audioCtx.createMediaElementSource(audio);
      compressorNode = audioCtx.createDynamicsCompressor();
      compressorNode.threshold.value = -20;
      compressorNode.knee.value = 24;
      compressorNode.ratio.value = 4;
      compressorNode.attack.value = 0.005;
      compressorNode.release.value = 0.25;

      makeupGainNode = audioCtx.createGain();
      makeupGainNode.gain.value = 1.3;

      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return true;
    } catch {
      webAudioFailed = true;
      return false;
    }
  }

  function applyAudioRouting() {
    if (!audioCtx || !sourceNode || !compressorNode || !makeupGainNode) return;
    if (routedLoudness === loudnessEnabled) return;
    try {
      sourceNode.disconnect();
      compressorNode.disconnect();
      makeupGainNode.disconnect();
      if (loudnessEnabled) {
        sourceNode.connect(compressorNode);
        compressorNode.connect(makeupGainNode);
        makeupGainNode.connect(audioCtx.destination);
      } else {
        sourceNode.connect(audioCtx.destination);
      }
      routedLoudness = loudnessEnabled;
    } catch {
      // Fallback: leave direct route intact
    }
  }

  const onPlay = () => {
    if (loudnessEnabled && routedLoudness !== true && ensureWebAudioGraph()) {
      applyAudioRouting();
    } else if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    callbacks.onStateChange({
      isPlaying: true,
      isBuffering: false,
      currentTime: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    });
  };

  const onPause = () =>
    callbacks.onStateChange({
      isPlaying: false,
      isBuffering: false,
      currentTime: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    });

  const onWaiting = () =>
    callbacks.onStateChange({
      isPlaying: !audio.paused,
      isBuffering: true,
    });

  const onTimeUpdate = () => {
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    callbacks.onTimeUpdate(audio.currentTime, dur);
  };

  const onLoadedMetadata = () => {
    if (pendingSeekSeconds !== null && pendingSeekSeconds > 0.5) {
      const target = Number.isFinite(audio.duration)
        ? Math.min(pendingSeekSeconds, Math.max(0, audio.duration - 1))
        : pendingSeekSeconds;
      pendingSeekSeconds = null;
      try {
        audio.currentTime = target;
      } catch {
        // ignore seek before ready
      }
    }
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    callbacks.onTimeUpdate(audio.currentTime, dur);
  };

  const onEnded = () => callbacks.onEnded();

  const onError = () => {
    const code = audio.error?.code;
    const msg =
      audio.error?.message || (code ? `MediaError code ${code}` : 'Audio playback error');
    callbacks.onError(msg);
  };

  audio.addEventListener('play', onPlay);
  audio.addEventListener('pause', onPause);
  audio.addEventListener('waiting', onWaiting);
  audio.addEventListener('timeupdate', onTimeUpdate);
  audio.addEventListener('loadedmetadata', onLoadedMetadata);
  audio.addEventListener('ended', onEnded);
  audio.addEventListener('error', onError);

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => {
      audio.play().catch(() => {});
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      audio.pause();
    });
    navigator.mediaSession.setActionHandler('previoustrack', () => {
      if (audio.currentTime > 3) {
        audio.currentTime = 0;
      } else {
        callbacks.onPrevRequested();
      }
    });
    navigator.mediaSession.setActionHandler('nexttrack', () => {
      callbacks.onNextRequested();
    });
  }

  return {
    supportsLoudnessLeveling: true,
    async loadAndPlay(track, stream, startAtSeconds) {
      pendingSeekSeconds = startAtSeconds && startAtSeconds > 0.5 ? startAtSeconds : null;
      if (stream.url.startsWith('http://127.0.0.1') || stream.url.startsWith('http://localhost')) {
        audio.crossOrigin = 'anonymous';
      } else {
        audio.removeAttribute('crossOrigin');
      }
      audio.src = stream.url;
      audio.load();

      // If resuming mid-track, seek on loadedmetadata before starting play() to avoid 0:00 blip
      if (pendingSeekSeconds !== null) {
        await new Promise<void>((resolve) => {
          const done = () => {
            audio.removeEventListener('loadedmetadata', done);
            audio.removeEventListener('error', done);
            resolve();
          };
          audio.addEventListener('loadedmetadata', done, { once: true });
          audio.addEventListener('error', done, { once: true });
        });
      }

      await audio.play();

      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title,
          artist: track.artist,
          artwork: [{ src: track.thumbnail, sizes: '480x360', type: 'image/jpeg' }],
        });
      }
    },
    async play() {
      if (audioCtx && audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      await audio.play();
    },
    async pause() {
      audio.pause();
    },
    async seekTo(seconds) {
      audio.currentTime = Math.max(0, seconds);
    },
    async setVolume(volume) {
      audio.volume = Math.max(0, Math.min(1, volume));
    },
    setLoudnessLeveling(enabled: boolean) {
      loudnessEnabled = enabled;
      if (enabled) {
        if (ensureWebAudioGraph()) {
          applyAudioRouting();
        }
      } else if (audioCtx) {
        applyAudioRouting();
      }
    },
    async stop() {
      pendingSeekSeconds = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    },
    destroy() {
      audio.pause();
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.removeAttribute('src');
      audio.load();
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    },
  };
}

export function createPlayerAdapter(callbacks: PlayerCallbacks): AudioPlayerAdapter {
  // Only Android has the Media3 NativeAudio plugin; iOS/iPadOS and Desktop use HTML5 audio
  if (Capacitor.getPlatform() === 'android') {
    return createNativePlayerAdapter(callbacks);
  }
  return createHtmlAudioAdapter(callbacks);
}
