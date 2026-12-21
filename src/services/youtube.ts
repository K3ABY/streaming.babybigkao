import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { StreamResult, Track } from '../types';

const INNERTUBE_API_BASE = 'https://www.youtube.com/youtubei/v1';

const WEB_CLIENT = {
  clientName: 'WEB',
  clientVersion: '2.20250301.00.00',
  hl: 'th',
  gl: 'TH',
};

const STREAM_CLIENTS = [
  {
    name: 'IOS',
    userAgent:
      'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    context: {
      client: {
        clientName: 'IOS',
        clientVersion: '20.10.4',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
        gl: 'US',
      },
    },
  },
  {
    name: 'ANDROID_VR',
    userAgent:
      'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    context: {
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.60.19',
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        osName: 'Android',
        osVersion: '12L',
        hl: 'en',
        gl: 'US',
      },
    },
  },
  {
    name: 'ANDROID',
    userAgent:
      'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    context: {
      client: {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 34,
        osName: 'Android',
        osVersion: '14',
        hl: 'en',
        gl: 'US',
      },
    },
  },
];

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function parseDurationText(text?: string): number {
  if (!text) return 0;
  const parts = text.split(':').map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function extractText(obj: any): string {
  if (!obj) return '';
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r: any) => r.text ?? '').join('');
  }
  return '';
}

function parseSearchResults(data: any): Track[] {
  const tracks: Track[] = [];
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents ?? [];

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents ?? [];
    for (const item of items) {
      const video = item?.videoRenderer;
      if (!video || !video.videoId) continue;

      const durationText = extractText(video.lengthText);
      const duration = parseDurationText(durationText);
      // Skip live streams without duration
      if (!durationText) continue;

      const thumbs = video.thumbnail?.thumbnails ?? [];
      const thumbnail =
        thumbs[thumbs.length - 1]?.url ||
        `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`;

      tracks.push({
        id: video.videoId,
        title: extractText(video.title) || 'Untitled',
        artist:
          extractText(video.ownerText) ||
          extractText(video.longBylineText) ||
          'Unknown Artist',
        thumbnail,
        duration,
        durationText,
      });
    }
  }
  return tracks;
}

async function searchViaCapacitor(query: string): Promise<Track[]> {
  const res = await CapacitorHttp.post({
    url: `${INNERTUBE_API_BASE}/search?prettyPrint=false`,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    },
    data: {
      context: { client: WEB_CLIENT },
      query,
    },
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`YouTube search failed (HTTP ${res.status})`);
  }

  return parseSearchResults(res.data);
}

async function getStreamViaCapacitor(videoId: string): Promise<StreamResult> {
  let lastError = 'ไม่สามารถดึงสตรีมเสียงได้';

  for (const client of STREAM_CLIENTS) {
    try {
      const res = await CapacitorHttp.post({
        url: `${INNERTUBE_API_BASE}/player?prettyPrint=false`,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
        },
        data: {
          videoId,
          context: client.context,
          contentCheckOk: true,
          racyCheckOk: true,
        },
      });

      if (res.status < 200 || res.status >= 300) {
        lastError = `${client.name} HTTP ${res.status}`;
        continue;
      }

      const adaptiveFormats: any[] = res.data?.streamingData?.adaptiveFormats ?? [];
      const audioFormats = adaptiveFormats
        .filter((f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/') && f.url)
        .sort((a, b) => {
          // Prefer audio/webm (Opus) for highest quality and universal Electron + Android WebView support
          const aWebm = a.mimeType.includes('audio/webm') ? 1 : 0;
          const bWebm = b.mimeType.includes('audio/webm') ? 1 : 0;
          if (aWebm !== bWebm) return bWebm - aWebm;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });

      if (audioFormats.length > 0) {
        const best = audioFormats[0];
        return {
          url: best.url,
          mimeType: best.mimeType,
          duration: Number(res.data?.videoDetails?.lengthSeconds || 0),
        };
      }

      lastError = `${client.name}: no direct audio stream`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(lastError);
}

export async function searchYouTube(query: string): Promise<Track[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  if (window.kaoBridge) {
    return window.kaoBridge.search(trimmed);
  }

  if (Capacitor.isNativePlatform()) {
    return searchViaCapacitor(trimmed);
  }

  throw new Error(
    'กรุณาเปิดผ่าน Desktop App (npm run electron:dev) หรือ Android APK เพื่อเชื่อมต่อ YouTube โดยตรง'
  );
}

export async function getAudioStream(videoId: string): Promise<StreamResult> {
  if (window.kaoBridge) {
    return window.kaoBridge.getStreamUrl(videoId);
  }

  if (Capacitor.isNativePlatform()) {
    return getStreamViaCapacitor(videoId);
  }

  throw new Error(
    'กรุณาเปิดผ่าน Desktop App (npm run electron:dev) หรือ Android APK เพื่อเล่นเสียง'
  );
}
