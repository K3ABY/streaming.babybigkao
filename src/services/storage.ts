import type { Playlist, Track } from '../types';

const RECENT_KEY = 'kao_stream_recent_tracks';
const LIKED_KEY = 'kao_stream_liked_tracks';
const PLAYLISTS_KEY = 'kao_stream_playlists';

function isValidTrack(item: unknown): item is Track {
  if (!item || typeof item !== 'object') return false;
  const t = item as Record<string, unknown>;
  return typeof t.id === 'string' && typeof t.title === 'string';
}

function sanitizeTrack(raw: Track): Track {
  return {
    id: raw.id,
    title: raw.title || 'Untitled',
    artist: raw.artist || 'Unknown Artist',
    thumbnail: raw.thumbnail || `https://i.ytimg.com/vi/${raw.id}/hqdefault.jpg`,
    duration: Number.isFinite(raw.duration) ? raw.duration : 0,
    durationText: raw.durationText || (raw.isLive ? 'LIVE' : '0:00'),
    isLive: Boolean(raw.isLive),
  };
}

function readTrackList(key: string, limit?: number): Track[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const list = parsed.filter(isValidTrack).map(sanitizeTrack);
    return typeof limit === 'number' ? list.slice(0, limit) : list;
  } catch {
    return [];
  }
}

export function loadRecentTracks(): Track[] {
  return readTrackList(RECENT_KEY, 20);
}

export function saveRecentTracks(tracks: Track[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(tracks.slice(0, 20)));
  } catch {
    // ignore storage quota errors
  }
}

export function loadLikedTracks(): Track[] {
  return readTrackList(LIKED_KEY);
}

export function saveLikedTracks(tracks: Track[]): void {
  try {
    localStorage.setItem(LIKED_KEY, JSON.stringify(tracks));
  } catch {
    // ignore storage quota errors
  }
}

export function loadPlaylists(): Playlist[] {
  try {
    const raw = localStorage.getItem(PLAYLISTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (p: unknown): p is Playlist =>
          Boolean(p) &&
          typeof p === 'object' &&
          typeof (p as Playlist).id === 'string' &&
          typeof (p as Playlist).name === 'string'
      )
      .map((p) => ({
        id: p.id,
        name: p.name.trim() || 'Untitled Playlist',
        tracks: Array.isArray(p.tracks) ? p.tracks.filter(isValidTrack).map(sanitizeTrack) : [],
      }));
  } catch {
    return [];
  }
}

export function savePlaylists(playlists: Playlist[]): void {
  try {
    localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists));
  } catch {
    // ignore storage quota errors
  }
}

export function createPlaylistObject(name: string): Playlist {
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `pl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    name: name.trim() || 'เพลย์ลิสต์ใหม่',
    tracks: [],
  };
}
