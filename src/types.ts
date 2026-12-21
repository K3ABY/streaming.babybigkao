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

export interface KaoBridge {
  search: (query: string) => Promise<Track[]>;
  getStreamUrl: (videoId: string, options?: StreamOptions) => Promise<StreamResult>;
  getRelated: (videoId: string) => Promise<Track[]>;
  platform: string;
}

declare global {
  interface Window {
    kaoBridge?: KaoBridge;
  }
}
