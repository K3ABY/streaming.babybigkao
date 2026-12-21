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
  loadAndPlay: (track: Track, stream: StreamResult) => Promise<void>;
  play: () => Promise<void>;
  pause: () => Promise<void>;
  seekTo: (seconds: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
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
    async loadAndPlay(track, stream) {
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
  audio.preload = 'auto';

  const onPlay = () =>
    callbacks.onStateChange({
      isPlaying: true,
      isBuffering: false,
      currentTime: audio.currentTime,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    });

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
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    callbacks.onTimeUpdate(audio.currentTime, dur);
  };

  const onEnded = () => callbacks.onEnded();

  const onError = () => {
    const code = audio.error?.code;
    const msg = audio.error?.message || (code ? `MediaError code ${code}` : 'Audio playback error');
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
    async loadAndPlay(track, stream) {
      audio.src = stream.url;
      audio.load();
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
    async stop() {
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
    },
  };
}

export function createPlayerAdapter(callbacks: PlayerCallbacks): AudioPlayerAdapter {
  if (Capacitor.isNativePlatform()) {
    return createNativePlayerAdapter(callbacks);
  }
  return createHtmlAudioAdapter(callbacks);
}
