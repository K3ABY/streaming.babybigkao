const { app, BrowserWindow, ipcMain, powerSaveBlocker, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const http = require('http');
const poTokenManager = require('./poToken.cjs');
const { createSabrAudioManager } = require('./sabrAudio.cjs');

const INVALIDATE_COOLDOWN_MS = 60 * 1000;
const CHUNK_TIMEOUT_MS = 15 * 1000;
let lastInvalidateAt = 0;
let mainWindow = null;
let tray = null;
let powerBlockerId = null;

// Minimal 16x16 green circle PNG for Windows/macOS/Linux system tray fallback
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAbElEQVR42mNgGGjACMR/gfQfNHwAiP+jsUEsJigbg48N/mPRQMoL2AAxLyDj4w0Q8wIyPt4AMS8g4+MNEP9DMg41QPyPzP8PxP/RzMc1AEk+mAb8RzMf1wAk+WAagE8+mAZk/v/A8P8/MgYA3W4z4S5e3qYAAAAASUVORK5CYII=';

function invalidateAuthWithCooldown() {
  const now = Date.now();
  if (now - lastInvalidateAt < INVALIDATE_COOLDOWN_MS) {
    return false;
  }
  lastInvalidateAt = now;
  poTokenManager.invalidate();
  resetYoutubeJsClient();
  return true;
}

function setPowerBlockerActive(active) {
  if (active) {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } else if (powerBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerBlockerId)) {
      powerSaveBlocker.stop(powerBlockerId);
    }
    powerBlockerId = null;
  }
}

function isTransientNetworkError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  const msg = String(err.message || '');
  return (
    name === 'TimeoutError' ||
    name === 'TypeError' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    msg.includes('timed out') ||
    msg.includes('ECONNRESET') ||
    msg.includes('fetch failed')
  );
}

async function readWithTimeout(reader, timeoutMs, abortSignal) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Stream read timed out after ${timeoutMs}ms`);
          err.name = 'TimeoutError';
          reject(err);
        }, timeoutMs);
        if (abortSignal) {
          abortSignal.addEventListener(
            'abort',
            () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true }
          );
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const INNERTUBE_API_BASE = 'https://www.youtube.com/youtubei/v1';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const MWEB_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36';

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
];

// Bounded in-memory stream URL cache (max 100 entries, TTL 30 min)
const MAX_STREAM_CACHE = 100;
const streamCache = new Map();
let proxyPort = 0;
let proxyServer = null;

// youtubei.js WebPO-paired session cache
let ytClient = null;
let ytClientKey = '';
let ytShimInstalled = false;

function resetYoutubeJsClient() {
  ytClient = null;
  ytClientKey = '';
}

async function getYoutubeJsClient(visitorData, sessionPoToken) {
  const key = `${visitorData || ''}:${sessionPoToken || ''}`;
  if (ytClient && ytClientKey === key) {
    return ytClient;
  }

  const ytjs = await import('youtubei.js');
  const { Innertube, Platform } = ytjs;

  if (!ytShimInstalled && Platform?.shim) {
    Platform.shim.eval = async (data, env) => {
      const output = typeof data === 'string' ? data : data?.output || '';
      const properties = [];
      if (env?.n) {
        properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
      }
      if (env?.sig) {
        properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
      }
      if (properties.length === 0) {
        return new Function(output)();
      }
      const code = `${output}\nreturn { ${properties.join(', ')} }`;
      return new Function(code)();
    };
    ytShimInstalled = true;
  }

  ytClient = await Innertube.create({
    visitor_data: visitorData || undefined,
    po_token: sessionPoToken || undefined,
    retrieve_player: true,
    generate_session_locally: false,
  });
  ytClientKey = key;
  return ytClient;
}

const sabrAudio = createSabrAudioManager({
  poTokenManager,
  getYoutubeJsClient,
});

async function resolveViaYoutubeJs(videoId, tokens) {
  const { visitorData, poToken, sessionPoToken } = tokens || {};
  const yt = await getYoutubeJsClient(visitorData, sessionPoToken || poToken);
  const clients = [
    { name: 'TV_EMBEDDED', userAgent: BROWSER_UA, useWebPo: true },
    { name: 'WEB_EMBEDDED', userAgent: BROWSER_UA, useWebPo: true },
    { name: 'TV', userAgent: BROWSER_UA, useWebPo: true },
    {
      name: 'ANDROID_VR',
      userAgent:
        'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      useWebPo: false,
    },
  ];

  let lastErr = 'youtubei.js: no audio format';

  for (const cfg of clients) {
    try {
      const info = await yt.getBasicInfo(videoId, {
        client: cfg.name,
        ...(cfg.useWebPo && (sessionPoToken || poToken)
          ? { po_token: sessionPoToken || poToken }
          : {}),
      });

      const adaptive = info?.streaming_data?.adaptive_formats || [];
      const audioFormats = adaptive
        .filter((f) => typeof f.mime_type === 'string' && f.mime_type.startsWith('audio/'))
        .sort((a, b) => {
          const aWebm = a.mime_type.includes('audio/webm') ? 1 : 0;
          const bWebm = b.mime_type.includes('audio/webm') ? 1 : 0;
          if (aWebm !== bWebm) return bWebm - aWebm;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });

      for (const fmt of audioFormats) {
        let finalUrl = '';
        let deciphered = false;
        const rawUrl = typeof fmt.url === 'string' ? fmt.url : '';

        // ALWAYS decipher first even when fmt.url exists so the 'n' anti-throttle param is transformed
        if (typeof fmt.decipher === 'function' && yt.session?.player) {
          try {
            const out = await Promise.resolve(fmt.decipher(yt.session.player));
            if (typeof out === 'string' && out.startsWith('http')) {
              finalUrl = out;
              deciphered = true;
            }
          } catch (decErr) {
            console.warn(
              `[KaoStream] Decipher failed on YTJS:${cfg.name} itag=${fmt.itag}:`,
              decErr?.message || decErr
            );
          }
        }

        if (!finalUrl && rawUrl) {
          finalUrl = rawUrl;
        }
        if (!finalUrl) continue;

        let nChanged = false;
        try {
          const oldN = rawUrl ? new URL(rawUrl).searchParams.get('n') : null;
          const newN = new URL(finalUrl).searchParams.get('n');
          nChanged = Boolean(newN && oldN !== newN);
        } catch {
          // ignore URL parse issues
        }

        const tokenForUrl = cfg.useWebPo ? poToken || sessionPoToken : null;
        if (tokenForUrl && !finalUrl.includes('pot=')) {
          finalUrl += `&pot=${encodeURIComponent(tokenForUrl)}`;
        }

        const entry = {
          url: finalUrl,
          itag: fmt.itag ?? null,
          clientName: `YTJS:${cfg.name}`,
          mimeType: fmt.mime_type,
          userAgent: cfg.userAgent,
          contentLength: Number(fmt.content_length || 0),
          duration: Number(info?.basic_info?.duration || 0),
          expiresAt: Date.now() + 30 * 60 * 1000,
        };

        console.log(
          `[KaoStream] Resolved ${videoId} via ${entry.clientName} | itag=${entry.itag} | size=${entry.contentLength} | webPo=${Boolean(tokenForUrl)} | deciphered=${deciphered} | nChanged=${nChanged}`
        );
        return entry;
      }

      const hasSabr = Boolean(info?.streaming_data?.server_abr_streaming_url);
      lastErr = `YTJS:${cfg.name}: no direct audio stream (sabrOnly=${hasSabr})`;
      console.warn(`[KaoStream] ${lastErr}`);
    } catch (err) {
      lastErr = `YTJS:${cfg.name}: ${err?.message || err}`;
      console.warn(`[KaoStream] ${lastErr}`);
    }
  }

  throw new Error(lastErr);
}

function pruneStreamCache() {
  const now = Date.now();
  for (const [key, entry] of streamCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      streamCache.delete(key);
    }
  }
  while (streamCache.size >= MAX_STREAM_CACHE) {
    const oldestKey = streamCache.keys().next().value;
    if (oldestKey === undefined) break;
    streamCache.delete(oldestKey);
  }
}

function evictStreamCache(videoId) {
  for (const key of Array.from(streamCache.keys())) {
    if (key === videoId || key.startsWith(`${videoId}:`)) {
      streamCache.delete(key);
    }
  }
}

function extractText(obj) {
  if (!obj) return '';
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (Array.isArray(obj.runs)) return obj.runs.map((r) => r.text || '').join('');
  return '';
}

function parseDurationText(text) {
  if (!text) return 0;
  const parts = text.split(':').map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function detectIsLive(video) {
  const badges = video?.badges || [];
  for (const b of badges) {
    const style = b?.metadataBadgeRenderer?.style || '';
    const label = (b?.metadataBadgeRenderer?.label || '').toUpperCase();
    if (style === 'BADGE_STYLE_TYPE_LIVE_NOW' || label === 'LIVE') {
      return true;
    }
  }
  const overlays = video?.thumbnailOverlays || [];
  for (const ov of overlays) {
    const style = ov?.thumbnailOverlayTimeStatusRenderer?.style || '';
    if (style === 'LIVE') return true;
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

function parseVideoRenderer(video) {
  if (!video || !video.videoId) return null;

  const durationText = extractText(video.lengthText);
  const isLive = detectIsLive(video);
  if (!durationText && !isLive) return null;

  const thumbs = video.thumbnail?.thumbnails || [];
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

async function searchYouTube(query) {
  const res = await fetch(`${INNERTUBE_API_BASE}/search?prettyPrint=false`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({
      context: { client: WEB_CLIENT },
      query,
    }),
  });

  if (!res.ok) {
    throw new Error(`YouTube search failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  const tracks = [];
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents || [];

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const track = parseVideoRenderer(item?.videoRenderer);
      if (track) tracks.push(track);
    }
  }

  return tracks;
}

async function getRelatedTracks(videoId) {
  const res = await fetch(`${INNERTUBE_API_BASE}/next?prettyPrint=false`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': BROWSER_UA,
    },
    body: JSON.stringify({
      context: { client: WEB_CLIENT },
      videoId,
    }),
  });

  if (!res.ok) {
    throw new Error(`YouTube related failed (HTTP ${res.status})`);
  }

  const data = await res.json();
  const tracks = [];
  const seen = new Set([videoId]);

  const secondary =
    data?.contents?.twoColumnWatchNextResults?.secondaryResults
      ?.secondaryResults?.results || [];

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
          ?.contentMetadataViewModel?.metadataRows || [];
      const artist = rows[0]?.metadataParts?.[0]?.text?.content || 'Unknown Artist';
      const overlays = lockup?.contentImage?.thumbnailViewModel?.overlays || [];
      let durationText = '';
      for (const ov of overlays) {
        const badges = ov?.thumbnailBottomOverlayViewModel?.badges || [];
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

async function resolveAudioStream(videoId, options = {}) {
  pruneStreamCache();
  let { poToken, visitorData } = options || {};
  let sessionPoToken = poToken;

  const bareCached = streamCache.get(videoId);
  if (!poToken && !visitorData && bareCached && bareCached.expiresAt > Date.now()) {
    return bareCached;
  }

  if (!poToken) {
    const minted = await poTokenManager.getTokens(videoId);
    if (minted) {
      poToken = minted.poToken;
      sessionPoToken = minted.sessionPoToken || minted.poToken;
      if (!visitorData) visitorData = minted.visitorData;
    }
  }

  const cacheKey = `${videoId}:${poToken || ''}:${visitorData || ''}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  let lastError = 'ไม่สามารถดึงสตรีมเสียงได้';

  // 1. Primary path: youtubei.js (MWEB / WEB / TV) paired with WebPO Token + decipher
  try {
    const entry = await resolveViaYoutubeJs(videoId, {
      visitorData,
      poToken,
      sessionPoToken,
    });
    pruneStreamCache();
    streamCache.set(cacheKey, entry);
    streamCache.set(videoId, entry);
    return entry;
  } catch (err) {
    lastError = err?.message || String(err);
    console.warn('[KaoStream] youtubei.js resolver failed, falling back to raw clients:', lastError);
  }

  // 2. Fallback path: raw mobile Innertube clients
  for (const client of STREAM_CLIENTS) {
    try {
      const res = await fetch(`${INNERTUBE_API_BASE}/player?prettyPrint=false`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
        },
        body: JSON.stringify({
          videoId,
          context: client.context,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      });

      if (!res.ok) {
        lastError = `${client.name} HTTP ${res.status}`;
        continue;
      }

      const data = await res.json();
      const adaptiveFormats = data?.streamingData?.adaptiveFormats || [];
      const audioFormats = adaptiveFormats
        .filter((f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/') && f.url)
        .sort((a, b) => {
          const aWebm = a.mimeType.includes('audio/webm') ? 1 : 0;
          const bWebm = b.mimeType.includes('audio/webm') ? 1 : 0;
          if (aWebm !== bWebm) return bWebm - aWebm;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });

      if (audioFormats.length > 0) {
        const best = audioFormats[0];
        const entry = {
          url: best.url,
          itag: best.itag ?? null,
          clientName: client.name,
          mimeType: best.mimeType,
          userAgent: client.userAgent,
          contentLength: Number(best.contentLength || 0),
          duration: Number(data?.videoDetails?.lengthSeconds || 0),
          expiresAt: Date.now() + 30 * 60 * 1000,
        };
        console.log(
          `[KaoStream] Fallback resolved ${videoId} via ${client.name} | itag=${entry.itag} | size=${entry.contentLength}`
        );
        pruneStreamCache();
        streamCache.set(cacheKey, entry);
        streamCache.set(videoId, entry);
        return entry;
      }

      lastError = `${client.name}: no direct audio stream`;
    } catch (err) {
      lastError = err.message || String(err);
    }
  }

  throw new Error(lastError);
}

const INITIAL_CHUNK_SIZE = 128 * 1024; // 128 KB fast first chunk for instant start/seek
const CHUNK_SIZE = 512 * 1024; // 512 KB bounded chunks thereafter

function startAudioProxy() {
  return new Promise((resolve) => {
    proxyServer = http.createServer(async (req, res) => {
      const abortController = new AbortController();
      let closed = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          closed = true;
          abortController.abort();
        }
      });

      try {
        const CORS_HEADERS = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
        };

        if (req.method === 'OPTIONS') {
          res.writeHead(204, CORS_HEADERS);
          res.end();
          return;
        }

        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (!parsed.pathname.startsWith('/stream/')) {
          res.writeHead(404, CORS_HEADERS);
          res.end('Not found');
          return;
        }

        const videoId = decodeURIComponent(parsed.pathname.slice('/stream/'.length));

        try {
          await sabrAudio.serveHttp(
            req,
            res,
            videoId,
            CORS_HEADERS,
            abortController,
            () => closed
          );
          return;
        } catch (sabrErr) {
          if (closed || sabrErr?.name === 'AbortError' || res.headersSent) {
            throw sabrErr;
          }
          console.warn(
            `[KaoStream][SABR] Fallback to direct proxy for ${videoId}:`,
            sabrErr?.message || sabrErr
          );
        }

        let stream = await resolveAudioStream(videoId);
        let totalSize = stream.contentLength;

        if (!totalSize) {
          let probe = await fetch(stream.url, {
            headers: { 'User-Agent': stream.userAgent, Range: 'bytes=0-1023' },
            signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]),
          });
          if (probe.status === 403 || probe.status === 410) {
            await probe.body?.cancel().catch(() => {});
            evictStreamCache(videoId);
            invalidateAuthWithCooldown();
            stream = await resolveAudioStream(videoId);
            totalSize = stream.contentLength;
            if (!totalSize) {
              probe = await fetch(stream.url, {
                headers: { 'User-Agent': stream.userAgent, Range: 'bytes=0-1023' },
                signal: AbortSignal.any([
                  abortController.signal,
                  AbortSignal.timeout(CHUNK_TIMEOUT_MS),
                ]),
              });
              if (probe.status === 403 || probe.status === 410) {
                await probe.body?.cancel().catch(() => {});
                res.writeHead(probe.status, CORS_HEADERS);
                res.end(`Upstream HTTP ${probe.status}`);
                return;
              }
            }
          }
          if (!totalSize) {
            if (!probe.ok && probe.status !== 206) {
              const status = probe.status;
              await probe.body?.cancel().catch(() => {});
              throw new Error(`Probe HTTP ${status}`);
            }
            const cr = probe.headers.get('content-range');
            const match = cr && cr.match(/\/(\d+)$/);
            if (match) {
              totalSize = Number(match[1]);
              stream.contentLength = totalSize;
            }
            await probe.body?.cancel().catch(() => {});
          }
        }

        if (!totalSize) {
          res.writeHead(502, CORS_HEADERS);
          res.end('สตรีมสด (LIVE) ยังไม่รองรับการเล่นเสียงตรงในโหมดนี้');
          return;
        }

        const contentType = stream.mimeType?.split(';')[0] || 'audio/webm';
        const rangeHeader = req.headers.range;
        let start = 0;
        let end = totalSize - 1;

        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
          if (match) {
            if (match[1]) start = Number(match[1]);
            if (match[2]) end = Math.min(Number(match[2]), totalSize - 1);
          }
          if (start >= totalSize) {
            res.writeHead(416, { ...CORS_HEADERS, 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
        }

        const sendHeaders = () => {
          if (res.headersSent) return;
          if (rangeHeader) {
            res.writeHead(206, {
              ...CORS_HEADERS,
              'Content-Type': contentType,
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${totalSize}`,
              'Accept-Ranges': 'bytes',
            });
          } else {
            res.writeHead(200, {
              ...CORS_HEADERS,
              'Content-Type': contentType,
              'Content-Length': String(totalSize),
              'Accept-Ranges': 'bytes',
            });
          }
        };

        if (req.method === 'HEAD') {
          sendHeaders();
          res.end();
          return;
        }

        const fetchChunkBuffer = async (from, to) => {
          const t0 = Date.now();
          const upstream = await fetch(stream.url, {
            headers: {
              'User-Agent': stream.userAgent,
              Range: `bytes=${from}-${to}`,
            },
            signal: AbortSignal.any([
              abortController.signal,
              AbortSignal.timeout(CHUNK_TIMEOUT_MS),
            ]),
          });

          if (!upstream.ok && upstream.status !== 206) {
            await upstream.body?.cancel().catch(() => {});
            return { status: upstream.status, buffer: null };
          }

          const arrBuf = await upstream.arrayBuffer();
          const elapsed = Date.now() - t0;
          if (elapsed > 2500) {
            console.warn(
              `[KaoStream] Slow chunk (${Math.round(arrBuf.byteLength / 1024)} KB in ${elapsed}ms) on ${videoId} via ${stream.clientName}`
            );
          }
          return { status: upstream.status, buffer: Buffer.from(arrBuf) };
        };

        const writeBufferSmoothly = async (buf) => {
          const SLICE = 64 * 1024;
          for (let offset = 0; offset < buf.length && !closed; offset += SLICE) {
            const slice = buf.subarray(offset, Math.min(offset + SLICE, buf.length));
            if (!res.write(slice)) {
              await new Promise((r) => {
                const onDone = () => {
                  res.removeListener('drain', onDone);
                  res.removeListener('close', onDone);
                  r();
                };
                res.once('drain', onDone);
                res.once('close', onDone);
              });
            }
          }
        };

        let pos = start;
        let retriedAuth = false;
        let nextPromise = null;

        try {
          while (pos <= end && !closed) {
            const activeChunkSize = pos === start ? INITIAL_CHUNK_SIZE : CHUNK_SIZE;
            const chunkEnd = Math.min(pos + activeChunkSize - 1, end);
            let result;

            const obtainChunk = async () => {
              if (nextPromise) {
                const prefetched = await nextPromise;
                nextPromise = null;
                if (prefetched.err) throw prefetched.err;
                return prefetched.res;
              }
              return fetchChunkBuffer(pos, chunkEnd);
            };

            try {
              result = await obtainChunk();
            } catch (err) {
              if (!closed && isTransientNetworkError(err)) {
                console.warn(
                  `[KaoStream] Transient chunk error at byte ${pos}, retrying once...`
                );
                result = await fetchChunkBuffer(pos, chunkEnd);
              } else {
                throw err;
              }
            }

            if ((result.status === 403 || result.status === 410) && !retriedAuth) {
              retriedAuth = true;
              console.warn(
                `[KaoStream] Upstream HTTP ${result.status} on ${videoId} (${stream.clientName}, itag=${stream.itag}) at byte ${pos}/${totalSize}, refreshing...`
              );
              evictStreamCache(videoId);
              invalidateAuthWithCooldown();
              const refreshed = await resolveAudioStream(videoId);
              if (
                res.headersSent &&
                (refreshed.contentLength !== totalSize || refreshed.itag !== stream.itag)
              ) {
                throw new Error(
                  `Refreshed stream changed format (itag ${stream.itag}->${refreshed.itag}, size ${totalSize}->${refreshed.contentLength})`
                );
              }
              stream = refreshed;
              result = await fetchChunkBuffer(pos, chunkEnd);
            }

            if (result.status === 403 || result.status === 410) {
              console.warn(
                `[KaoStream] Cutoff HTTP ${result.status} on ${videoId} (${stream.clientName}, itag=${stream.itag}) at byte ${pos}/${totalSize}`
              );
              evictStreamCache(videoId);
              throw new Error(`Upstream HTTP ${result.status} at byte ${pos}`);
            }

            if (!result.buffer) {
              throw new Error(`Upstream HTTP ${result.status} at byte ${pos}`);
            }

            sendHeaders();

            // Prefetch next 512KB chunk into RAM while writing current chunk smoothly
            const nextPos = chunkEnd + 1;
            if (nextPos <= end && !closed) {
              const nextEnd = Math.min(nextPos + CHUNK_SIZE - 1, end);
              nextPromise = fetchChunkBuffer(nextPos, nextEnd)
                .then((r) => ({ res: r, err: null }))
                .catch((err) => ({ res: null, err }));
            }

            await writeBufferSmoothly(result.buffer);
            pos = nextPos;
          }
        } finally {
          nextPromise = null;
        }

        if (!closed && res.headersSent) res.end();
      } catch (err) {
        if (closed || err?.name === 'AbortError') return;
        console.error('[KaoStream] Proxy error:', err?.message || err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Access-Control-Allow-Origin': '*' });
          res.end(err?.message || 'Stream error');
        } else {
          res.destroy();
        }
      }
    });

    proxyServer.listen(0, '127.0.0.1', () => {
      proxyPort = proxyServer.address().port;
      resolve(proxyPort);
    });
  });
}

function createTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
    tray = new Tray(icon);
    tray.setToolTip('Kao Stream');

    const toggleWindow = () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
      }
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    };

    const sendCommand = (cmd) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tray:command', cmd);
      }
    };

    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show / Hide', click: toggleWindow },
        { type: 'separator' },
        { label: 'Play / Pause', click: () => sendCommand('toggle-play') },
        { label: 'Next Track', click: () => sendCommand('next') },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            app.quit();
          },
        },
      ])
    );

    tray.on('click', toggleWindow);
  } catch (err) {
    console.warn('[KaoStream] Tray init skipped:', err?.message || err);
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 720,
    minHeight: 540,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else if (!app.isPackaged && process.argv.includes('--dev')) {
    win.loadURL('http://localhost:5173');
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

app.whenReady().then(async () => {
  await startAudioProxy();

  ipcMain.handle('yt:search', async (_event, query) => {
    return searchYouTube(query);
  });

  ipcMain.handle('yt:stream', async (_event, videoId, options) => {
    try {
      const session = await sabrAudio.getOrStartSession(videoId);
      return {
        url: `http://127.0.0.1:${proxyPort}/stream/${encodeURIComponent(videoId)}`,
        mimeType: session.mimeType,
        duration: session.duration,
        contentLength: session.complete ? session.totalBytes : 0,
      };
    } catch (sabrErr) {
      const msg = sabrErr?.message || String(sabrErr);
      if (msg.includes('สตรีมสด (LIVE)')) throw sabrErr;
      console.warn('[KaoStream][SABR] yt:stream fallback:', msg);
      const stream = await resolveAudioStream(videoId, options);
      return {
        url: `http://127.0.0.1:${proxyPort}/stream/${encodeURIComponent(videoId)}`,
        mimeType: stream.mimeType,
        duration: stream.duration,
        contentLength: stream.contentLength,
      };
    }
  });

  ipcMain.handle('yt:related', async (_event, videoId) => {
    return getRelatedTracks(videoId);
  });

  ipcMain.handle('app:setPlaybackActive', (_event, active) => {
    setPowerBlockerActive(Boolean(active));
  });

  createWindow();
  createTray();

  // Non-blocking startup pre-warm so the first track starts faster
  poTokenManager
    .getTokens()
    .then((t) => getYoutubeJsClient(t?.visitorData, t?.sessionPoToken))
    .catch(() => {});

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  setPowerBlockerActive(false);
  sabrAudio.destroyAll();
  if (tray) {
    tray.destroy();
    tray = null;
  }
  resetYoutubeJsClient();
  poTokenManager.destroy();
  if (proxyServer) proxyServer.close();
});

app.on('window-all-closed', () => {
  setPowerBlockerActive(false);
  sabrAudio.destroyAll();
  resetYoutubeJsClient();
  poTokenManager.destroy();
  if (proxyServer) proxyServer.close();
  if (process.platform !== 'darwin') app.quit();
});