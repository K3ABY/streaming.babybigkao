const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const http = require('http');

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

// Bounded in-memory stream URL cache (max 100 entries, TTL 30 min)
const MAX_STREAM_CACHE = 100;
const streamCache = new Map();
let proxyPort = 0;
let proxyServer = null;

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
  if (!extractText(video?.lengthText) && (viewText.includes('watching') || viewText.includes('live') || viewText.includes('กำลังดู'))) {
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
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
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
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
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

    // Newer Innertube lockupViewModel fallback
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
  const { poToken, visitorData } = options || {};
  const cacheKey = `${videoId}:${poToken || ''}:${visitorData || ''}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  let lastError = 'ไม่สามารถดึงสตรีมเสียงได้';

  for (const client of STREAM_CLIENTS) {
    try {
      const clientContext = {
        ...client.context,
        client: {
          ...client.context.client,
          ...(visitorData ? { visitorData } : {}),
        },
      };

      const body = {
        videoId,
        context: clientContext,
        contentCheckOk: true,
        racyCheckOk: true,
        ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {}),
      };

      const res = await fetch(`${INNERTUBE_API_BASE}/player?prettyPrint=false`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
        },
        body: JSON.stringify(body),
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
          // Prefer audio/webm (Opus) because Electron's Chromium supports Opus natively (not proprietary AAC)
          const aWebm = a.mimeType.includes('audio/webm') ? 1 : 0;
          const bWebm = b.mimeType.includes('audio/webm') ? 1 : 0;
          if (aWebm !== bWebm) return bWebm - aWebm;
          return (b.bitrate || 0) - (a.bitrate || 0);
        });

      if (audioFormats.length > 0) {
        const best = audioFormats[0];
        let finalUrl = best.url;
        if (poToken && !finalUrl.includes('pot=')) {
          finalUrl += `&pot=${encodeURIComponent(poToken)}`;
        }
        const entry = {
          url: finalUrl,
          mimeType: best.mimeType,
          userAgent: client.userAgent,
          contentLength: Number(best.contentLength || 0),
          duration: Number(data?.videoDetails?.lengthSeconds || 0),
          expiresAt: Date.now() + 30 * 60 * 1000,
        };
        pruneStreamCache();
        streamCache.set(cacheKey, entry);
        // Also store under bare videoId so proxy lookup finds the latest resolved entry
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

const CHUNK_SIZE = 512 * 1024; // 512 KB bounded chunks required by YouTube CDN

function startAudioProxy() {
  return new Promise((resolve) => {
    proxyServer = http.createServer(async (req, res) => {
      const abortController = new AbortController();
      let closed = false;
      req.on('close', () => {
        closed = true;
        abortController.abort();
      });

      try {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        if (!parsed.pathname.startsWith('/stream/')) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const videoId = decodeURIComponent(parsed.pathname.slice('/stream/'.length));
        const stream = await resolveAudioStream(videoId);
        let totalSize = stream.contentLength;

        // If contentLength wasn't in metadata, probe first 1KB to read Content-Range total
        if (!totalSize) {
          const probe = await fetch(stream.url, {
            headers: { 'User-Agent': stream.userAgent, Range: 'bytes=0-1023' },
            signal: abortController.signal,
          });
          if (probe.status === 403 || probe.status === 410) {
            evictStreamCache(videoId);
            await probe.body?.cancel().catch(() => {});
            res.writeHead(probe.status);
            res.end(`Upstream HTTP ${probe.status}`);
            return;
          }
          const cr = probe.headers.get('content-range');
          const match = cr && cr.match(/\/(\d+)$/);
          if (match) {
            totalSize = Number(match[1]);
            stream.contentLength = totalSize;
          }
          await probe.body?.cancel().catch(() => {});
        }

        if (!totalSize) {
          res.writeHead(502);
          res.end('Unable to determine audio size');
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
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            'Content-Type': contentType,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
          });
        } else {
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': String(totalSize),
            'Accept-Ranges': 'bytes',
          });
        }

        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        // Stream in bounded 512KB chunks so googlevideo.com always returns 206
        let pos = start;
        while (pos <= end && !closed) {
          const chunkEnd = Math.min(pos + CHUNK_SIZE - 1, end);
          const upstream = await fetch(stream.url, {
            headers: {
              'User-Agent': stream.userAgent,
              Range: `bytes=${pos}-${chunkEnd}`,
            },
            signal: abortController.signal,
          });

          if (upstream.status === 403 || upstream.status === 410) {
            evictStreamCache(videoId);
            throw new Error(`Upstream HTTP ${upstream.status}`);
          }

          if (!upstream.ok && upstream.status !== 206) {
            throw new Error(`Upstream HTTP ${upstream.status}`);
          }

          if (upstream.body) {
            const reader = upstream.body.getReader();
            while (!closed) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!res.write(Buffer.from(value))) {
                await new Promise((r) => {
                  const onDone = () => {
                    res.removeListener('drain', onDone);
                    req.removeListener('close', onDone);
                    r();
                  };
                  res.once('drain', onDone);
                  req.once('close', onDone);
                });
              }
            }
          }
          pos = chunkEnd + 1;
        }

        if (!closed) res.end();
      } catch (err) {
        if (closed || err?.name === 'AbortError') return;
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end(err.message || 'Stream error');
      }
    });

    proxyServer.listen(0, '127.0.0.1', () => {
      proxyPort = proxyServer.address().port;
      resolve(proxyPort);
    });
  });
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
    },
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
    const stream = await resolveAudioStream(videoId, options);
    return {
      url: `http://127.0.0.1:${proxyPort}/stream/${encodeURIComponent(videoId)}`,
      mimeType: stream.mimeType,
      duration: stream.duration,
      contentLength: stream.contentLength,
    };
  });

  ipcMain.handle('yt:related', async (_event, videoId) => {
    return getRelatedTracks(videoId);
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (proxyServer) proxyServer.close();
  if (process.platform !== 'darwin') app.quit();
});
