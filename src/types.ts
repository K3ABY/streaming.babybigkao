export interface Track {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  durationText: string;
  isLive?: boolean;
}

export interface Playlist {
  id: string;
  name: string;
  tracks: Track[];
}

export type RepeatMode = 'off' | 'all' | 'one';

export interface StreamOptions {
  poToken?: string;
  visitorData?: string;
}

export interface StreamResult {
  url: string;
  mimeType?: string;
  duration?: number;
  userAgent?: string;
  contentLength?: number;
}

export type TrayCommand = 'toggle-play' | 'next';

export interface KaoBridge {
  search: (query: string) => Promise<Track[]>;
  getStreamUrl: (videoId: string, options?: StreamOptions) => Promise<StreamResult>;
  getRelated: (videoId: string) => Promise<Track[]>;
  setPlaybackActive?: (active: boolean) => Promise<void>;
  onTrayCommand?: (callback: (command: TrayCommand) => void) => () => void;
  platform: string;
}

declare global {
  interface Window {
    kaoBridge?: KaoBridge;
  }
}
