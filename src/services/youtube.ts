import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { StreamOptions, StreamResult, Track } from '../types';
import { poTokenManager } from './poToken';

const INNERTUBE_API_BASE = 'https://www.youtube.com/youtubei/v1';

const WEB_CLIENT = {
  clientName: 'WEB',
  clientVersion: '2.20250301.00.00',
  hl: 'th',
  gl: 'TH',
};

const STREAM_CLIENTS = [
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

function detectIsLive(video: any): boolean {
  const badges = video?.badges ?? [];
  for (const b of badges) {
    const style = b?.metadataBadgeRenderer?.style ?? '';
    const label = String(b?.metadataBadgeRenderer?.label ?? '').toUpperCase();
    if (style === 'BADGE_STYLE_TYPE_LIVE_NOW' || label === 'LIVE') {
      return true;
    }
  }
  const overlays = video?.thumbnailOverlays ?? [];
  for (const ov of overlays) {
    if (ov?.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE') {
      return true;
    }
  }
  const viewText = extractText(video?.viewCountText).toLowerCase();
  if (
    !extractText(video?.lengthText) &&
    (viewText.includes('watching') ||
      viewText.includes('live') ||
      viewText.includes('กำลังดู'))
  ) {
    return true;
  }
  return false;
}

function parseVideoRenderer(video: any): Track | null {
  if (!video || !video.videoId) return null;

  const durationText = extractText(video.lengthText);
  const isLive = detectIsLive(video);
  if (!durationText && !isLive) return null;

  const thumbs = video.thumbnail?.thumbnails ?? [];
  const thumbnail =
    thumbs[thumbs.length - 1]?.url ||
    `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`;

  return {
    id: video.videoId,
    title: extractText(video.title) || 'Untitled',
    artist:
      extractText(video.ownerText) ||
      extractText(video.shortBylineText) ||
      extractText(video.longBylineText) ||
      'Unknown Artist',
    thumbnail,
    duration: isLive ? 0 : parseDurationText(durationText),
    durationText: isLive ? 'LIVE' : durationText,
    isLive,
  };
}

function parseSearchResults(data: any): Track[] {
  const tracks: Track[] = [];
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents ?? [];

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents ?? [];
    for (const item of items) {
      const track = parseVideoRenderer(item?.videoRenderer);
      if (track) tracks.push(track);
    }
  }
  return tracks;
}

function parseRelatedResults(data: any, currentVideoId: string): Track[] {
  const tracks: Track[] = [];
  const seen = new Set<string>([currentVideoId]);

  const secondary =
    data?.contents?.twoColumnWatchNextResults?.secondaryResults
      ?.secondaryResults?.results ?? [];

  for (const item of secondary) {
    const compact = item?.compactVideoRenderer;
    if (compact) {
      const track = parseVideoRenderer(compact);
      if (track && !track.isLive && !seen.has(track.id)) {
        seen.add(track.id);
        tracks.push(track);
      }
      continue;
    }

    const lockup = item?.lockupViewModel;
    const lockupId = lockup?.contentId;
    if (lockup && lockupId && !seen.has(lockupId)) {
      const title = lockup?.metadata?.lockupMetadataViewModel?.title?.content || '';
      const rows =
        lockup?.metadata?.lockupMetadataViewModel?.metadata
          ?.contentMetadataViewModel?.metadataRows ?? [];
      const artist = rows[0]?.metadataParts?.[0]?.text?.content || 'Unknown Artist';
      const overlays = lockup?.contentImage?.thumbnailViewModel?.overlays ?? [];
      let durationText = '';
      for (const ov of overlays) {
        const badges = ov?.thumbnailBottomOverlayViewModel?.badges ?? [];
        for (const b of badges) {
          const text = b?.thumbnailBadgeViewModel?.text;
          if (text && /^\d+:\d+/.test(text)) {
            durationText = text;
          }
        }
      }
      if (title && durationText) {
        seen.add(lockupId);
        tracks.push({
          id: lockupId,
          title,
          artist,
          thumbnail: `https://i.ytimg.com/vi/${lockupId}/hqdefault.jpg`,
          duration: parseDurationText(durationText),
          durationText,
          isLive: false,
        });
      }
    }
  }

  return tracks.slice(0, 15);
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

async function getRelatedViaCapacitor(videoId: string): Promise<Track[]> {
  const res = await CapacitorHttp.post({
    url: `${INNERTUBE_API_BASE}/next?prettyPrint=false`,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    },
    data: {
      context: { client: WEB_CLIENT },
      videoId,
    },
  });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`YouTube related failed (HTTP ${res.status})`);
  }

  return parseRelatedResults(res.data, videoId);
}

const INVALIDATE_COOLDOWN_MS = 60 * 1000;
let lastInvalidateAt = 0;

async function getStreamViaCapacitor(
  videoId: string,
  options?: StreamOptions
): Promise<StreamResult> {
  let lastError = 'ไม่สามารถดึงสตรีมเสียงได้';
  let poToken = options?.poToken;
  let sessionPoToken = poToken;
  let visitorData = options?.visitorData;

  if (!poToken) {
    const minted = await poTokenManager.getTokens(videoId);
    if (minted) {
      poToken = minted.poToken;
      sessionPoToken = minted.sessionPoToken || minted.poToken;
      if (!visitorData) visitorData = minted.visitorData;
    }
  }

  for (const client of STREAM_CLIENTS) {
    try {
      const useWebPo = (client as { useWebPo?: boolean }).useWebPo === true;
      const clientContext = {
        ...client.context,
        client: {
          ...client.context.client,
          ...(visitorData ? { visitorData } : {}),
        },
      };

      const res = await CapacitorHttp.post({
        url: `${INNERTUBE_API_BASE}/player?prettyPrint=false`,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
        },
        data: {
          videoId,
          context: clientContext,
          contentCheckOk: true,
          racyCheckOk: true,
          ...(useWebPo && (sessionPoToken || poToken)
            ? { serviceIntegrityDimensions: { poToken: sessionPoToken || poToken } }
            : {}),
        },
      });

      if (res.status < 200 || res.status >= 300) {
        lastError = `${client.name} HTTP ${res.status}`;
        continue;
      }

      const isLiveContent = Boolean(res.data?.videoDetails?.isLiveContent);
      const hasHlsManifest = Boolean(res.data?.streamingData?.hlsManifestUrl);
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
        const contentLength = Number(best.contentLength || 0);
        if ((isLiveContent || hasHlsManifest) && contentLength <= 0) {
          throw new Error('สตรีมสด (LIVE) ยังไม่รองรับการเล่นเสียงตรงในโหมดนี้');
        }
        let finalUrl: string = best.url;
        if (useWebPo && poToken && !finalUrl.includes('pot=')) {
          finalUrl += `&pot=${encodeURIComponent(poToken)}`;
        }
        return {
          url: finalUrl,
          mimeType: best.mimeType,
          duration: Number(res.data?.videoDetails?.lengthSeconds || 0),
          userAgent: client.userAgent,
          contentLength,
        };
      }

      if (isLiveContent || hasHlsManifest) {
        throw new Error('สตรีมสด (LIVE) ยังไม่รองรับการเล่นเสียงตรงในโหมดนี้');
      }

      lastError = `${client.name}: no direct audio stream`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (lastError.includes('สตรีมสด (LIVE)')) {
        throw new Error(lastError);
      }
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

export async function getAudioStream(
  videoId: string,
  options?: StreamOptions
): Promise<StreamResult> {
  if (window.kaoBridge) {
    return window.kaoBridge.getStreamUrl(videoId, options);
  }

  if (Capacitor.isNativePlatform()) {
    return getStreamViaCapacitor(videoId, options);
  }

  throw new Error(
    'กรุณาเปิดผ่าน Desktop App (npm run electron:dev) หรือ Android APK เพื่อเล่นเสียง'
  );
}

export async function getRelatedTracks(videoId: string): Promise<Track[]> {
  if (window.kaoBridge) {
    return window.kaoBridge.getRelated(videoId);
  }

  if (Capacitor.isNativePlatform()) {
    return getRelatedViaCapacitor(videoId);
  }

  return [];
}

export function invalidatePoToken(): boolean {
  const now = Date.now();
  if (now - lastInvalidateAt < INVALIDATE_COOLDOWN_MS) {
    return false;
  }
  lastInvalidateAt = now;
  poTokenManager.invalidate();
  return true;
}