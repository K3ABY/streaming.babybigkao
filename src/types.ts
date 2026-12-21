export interface Track {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  durationText: string;
}

export interface StreamResult {
  url: string;
  mimeType?: string;
  duration?: number;
}

export interface KaoBridge {
  search: (query: string) => Promise<Track[]>;
  getStreamUrl: (videoId: string) => Promise<StreamResult>;
  platform: string;
}

declare global {
  interface Window {
    kaoBridge?: KaoBridge;
  }
}
