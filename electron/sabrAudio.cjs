const MAX_CACHED_TRACKS = 4;
const MAX_TRACK_BYTES = 48 * 1024 * 1024; // 48 MB cap per track (~40 min Opus)
const MAX_TOTAL_CACHE_BYTES = 64 * 1024 * 1024; // 64 MB total RAM cap
const WAIT_TIMEOUT_MS = 20_000;

const CLIENT_NAME_FALLBACK = {
  WEB: 1,
  MWEB: 2,
};

let sabrDepsPromise = null;
async function loadSabrDeps() {
  if (!sabrDepsPromise) {
    sabrDepsPromise = Promise.all([
      import('googlevideo/sabr-stream'),
      import('googlevideo/utils'),
      import('youtubei.js'),
    ]).then(([sabrMod, utilsMod, ytjsMod]) => ({
      SabrStream: sabrMod.SabrStream,
      buildSabrFormat: utilsMod.buildSabrFormat,
      EnabledTrackTypes: utilsMod.EnabledTrackTypes,
      Constants: ytjsMod.Constants,
    }));
  }
  return sabrDepsPromise;
}

class SabrTrackSession {
  constructor(videoId, mimeType, duration, itag, clientName) {
    this.videoId = videoId;
    this.mimeType = mimeType || 'audio/webm';
    this.duration = duration || 0;
    this.itag = itag ?? null;
    this.clientName = clientName || 'SABR:WEB';
    this.chunks = [];
    this.buffer = null; // Coalesced once complete === true
    this.totalBytes = 0;
    this.complete = false;
    this.error = null;
    this.sabrStream = null;
    this.waiters = new Set();
    this.createdAt = Date.now();
    this.lastAccessedAt = Date.now();
  }

  append(buf) {
    if (!buf || buf.length === 0) return;
    if (this.totalBytes + buf.length > MAX_TRACK_BYTES) {
      throw new Error(`Track exceeded ${Math.round(MAX_TRACK_BYTES / (1024 * 1024))} MB SABR buffer cap`);
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    this._notify();
  }

  finish() {
    this.buffer = this.chunks.length > 0 ? Buffer.concat(this.chunks, this.totalBytes) : Buffer.alloc(0);
    this.chunks = [];
    this.complete = true;
    this.sabrStream = null;
    this._notify();
  }

  fail(err) {
    this.error = err instanceof Error ? err : new Error(String(err || 'SABR stream error'));
    this.sabrStream = null;
    this._notify();
  }

  async abort() {
    const s = this.sabrStream;
    this.sabrStream = null;
    if (s && typeof s.abort === 'function') {
      try {
        await s.abort();
      } catch {
        // ignore abort errors
      }
    }
    if (!this.complete && !this.error) {
      this.error = new Error('SABR session aborted');
      this._notify();
    }
  }

  _notify() {
    for (const resolve of this.waiters) {
      resolve();
    }
    this.waiters.clear();
  }

  waitForChange(abortSignal, timeoutMs = WAIT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (abortSignal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }

      let timer = null;
      const cleanup = () => {
        this.waiters.delete(onNotify);
        if (timer) clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      };

      const onNotify = () => {
        cleanup();
        resolve();
      };

      const onAbort = () => {
        cleanup();
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };

      timer = setTimeout(() => {
        cleanup();
        const err = new Error(`SABR buffer stalled for ${timeoutMs}ms`);
        err.name = 'TimeoutError';
        reject(err);
      }, timeoutMs);

      this.waiters.add(onNotify);
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}

function createSabrAudioManager({ poTokenManager, getYoutubeJsClient }) {
  const sessions = new Map(); // videoId -> SabrTrackSession
  const starting = new Map(); // videoId -> Promise<SabrTrackSession>

  function evictIfNeeded(keepVideoId) {
    const calcTotalBytes = () => {
      let sum = 0;
      for (const s of sessions.values()) sum += s.totalBytes;
      return sum;
    };

    while (
      sessions.size > MAX_CACHED_TRACKS ||
      (sessions.size > 1 && calcTotalBytes() > MAX_TOTAL_CACHE_BYTES)
    ) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [vid, s] of sessions.entries()) {
        if (vid === keepVideoId) continue;
        if (s.lastAccessedAt < oldestAt) {
          oldestAt = s.lastAccessedAt;
          oldestKey = vid;
        }
      }
      if (!oldestKey) break;
      const victim = sessions.get(oldestKey);
      sessions.delete(oldestKey);
      if (victim && !victim.complete) {
        victim.abort().catch(() => {});
      }
    }
  }

  async function fetchSabrParams(videoId, yt, preferredClients = ['WEB', 'MWEB']) {
    let lastErr = 'No SABR parameters available';

    for (const clientName of preferredClients) {
      try {
        const info = await yt.getBasicInfo(videoId, { client: clientName });
        const status = info?.playability_status?.status;
        if (status && status !== 'OK') {
          lastErr = `${clientName} playability=${status} (${info?.playability_status?.reason || ''})`;
          continue;
        }

        const isLive = Boolean(info?.basic_info?.is_live);
        const sd = info?.streaming_data;
        const rawSabrUrl = sd?.server_abr_streaming_url;
        const ustreamerConfig =
          info?.player_config?.media_common_config?.media_ustreamer_request_config
            ?.video_playback_ustreamer_config;
        const adaptiveFormats = sd?.adaptive_formats || [];

        if (!rawSabrUrl || !ustreamerConfig || adaptiveFormats.length === 0) {
          lastErr = `${clientName} missing SABR fields`;
          continue;
        }

        if (isLive) {
          throw new Error('สตรีมสด (LIVE) ยังไม่รองรับการเล่นเสียงตรงในโหมดนี้');
        }

        const serverAbrStreamingUrl =
          typeof yt.session?.player?.decipher === 'function'
            ? await Promise.resolve(yt.session.player.decipher(rawSabrUrl))
            : rawSabrUrl;

        return {
          clientName,
          info,
          serverAbrStreamingUrl,
          videoPlaybackUstreamerConfig: ustreamerConfig,
          adaptiveFormats,
          duration: Number(info?.basic_info?.duration || 0),
        };
      } catch (err) {
        const msg = err?.message || String(err);
        if (msg.includes('สตรีมสด (LIVE)')) throw err;
        lastErr = `${clientName}: ${msg}`;
        console.warn(`[KaoStream][SABR] ${lastErr}`);
      }
    }

    throw new Error(lastErr);
  }

  async function startSession(videoId) {
    const { SabrStream, buildSabrFormat, EnabledTrackTypes, Constants } = await loadSabrDeps();

    const tokens = await poTokenManager.getTokens(videoId);
    const visitorData = tokens?.visitorData;
    const sessionPoToken = tokens?.sessionPoToken || tokens?.poToken;
    const contentPoToken = tokens?.poToken || sessionPoToken;

    const yt = await getYoutubeJsClient(visitorData, sessionPoToken);
    const params = await fetchSabrParams(videoId, yt, ['WEB', 'MWEB']);

    const sabrFormats = params.adaptiveFormats.map((f) => buildSabrFormat(f));
    const audioFormats = sabrFormats
      .filter((f) => typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/'))
      .sort((a, b) => {
        // Prefer audio/webm (Opus) because Electron Chromium decodes Opus natively
        const aWebm = a.mimeType.includes('audio/webm') ? 1 : 0;
        const bWebm = b.mimeType.includes('audio/webm') ? 1 : 0;
        if (aWebm !== bWebm) return bWebm - aWebm;
        return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
      });

    if (audioFormats.length === 0) {
      throw new Error(`SABR:${params.clientName}: no audio formats`);
    }

    const bestAudio = audioFormats[0];
    const clientNameNum = Number(
      Constants?.CLIENT_NAME_IDS?.[params.clientName] ??
        CLIENT_NAME_FALLBACK[params.clientName] ??
        1
    );
    const clientVersion = yt.session?.context?.client?.clientVersion || '2.20250301.00.00';

    const sabrStream = new SabrStream({
      videoId,
      serverAbrStreamingUrl: params.serverAbrStreamingUrl,
      videoPlaybackUstreamerConfig: params.videoPlaybackUstreamerConfig,
      clientInfo: {
        clientName: clientNameNum,
        clientVersion,
      },
      poToken: contentPoToken || undefined,
      formats: sabrFormats,
      stripDuplicateInit: true,
      callbacks: {
        onMintPoToken: async () => {
          const fresh = await poTokenManager.getTokens(videoId);
          return fresh?.poToken || fresh?.sessionPoToken || contentPoToken || '';
        },
        onReloadPlayerResponse: async () => {
          console.log(`[KaoStream][SABR] Reloading player response for ${videoId}...`);
          const reloaded = await fetchSabrParams(videoId, yt, [params.clientName, 'MWEB', 'WEB']);
          return {
            serverAbrStreamingUrl: reloaded.serverAbrStreamingUrl,
            videoPlaybackUstreamerConfig: reloaded.videoPlaybackUstreamerConfig,
          };
        },
      },
    });

    const started = await Promise.resolve(
      sabrStream.start({
        audioFormat: bestAudio,
        audioPreferences: {
          container: bestAudio.mimeType.includes('audio/webm') ? 'webm' : 'mp4',
          preferredAudioCodec: bestAudio.mimeType.includes('audio/webm') ? 'opus' : 'aac',
        },
        enabledTrackTypes: EnabledTrackTypes?.AUDIO_ONLY ?? 2,
        maxRetries: 5,
        stallDetectionMs: 15_000,
      })
    );

    if (!started?.audioStream) {
      await sabrStream.abort?.().catch?.(() => {});
      throw new Error('SabrStream.start() did not return audioStream');
    }

    const chosenFormat = started.selectedFormats?.audioFormat || bestAudio;
    const session = new SabrTrackSession(
      videoId,
      chosenFormat.mimeType || bestAudio.mimeType,
      params.duration,
      chosenFormat.itag ?? bestAudio.itag,
      `SABR:${params.clientName}`
    );
    session.sabrStream = sabrStream;

    sessions.set(videoId, session);
    evictIfNeeded(videoId);

    console.log(
      `[KaoStream][SABR] Started ${videoId} via ${session.clientName} | itag=${session.itag} | mime=${session.mimeType} | webPo=${Boolean(contentPoToken)}`
    );

    // Pump SABR audioStream into progressive RAM buffer in the background
    (async () => {
      const reader = started.audioStream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            session.append(buf);
          }
        }
        if (session.totalBytes === 0) {
          throw new Error('SABR audioStream ended with 0 bytes');
        }
        session.finish();
        console.log(
          `[KaoStream][SABR] Completed ${videoId} (${(session.totalBytes / (1024 * 1024)).toFixed(2)} MB)`
        );
        evictIfNeeded(videoId);
      } catch (err) {
        console.warn(`[KaoStream][SABR] Stream failed for ${videoId}:`, err?.message || err);
        session.fail(err);
        if (sessions.get(videoId) === session) {
          sessions.delete(videoId);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();

    // Wait for the first bytes so we confirm SABR is actually flowing before replying to the UI
    while (session.totalBytes === 0 && !session.complete && !session.error) {
      await session.waitForChange(null, WAIT_TIMEOUT_MS);
    }
    if (session.error) {
      throw session.error;
    }

    return session;
  }

  async function getOrStartSession(videoId) {
    const existing = sessions.get(videoId);
    if (existing && !existing.error) {
      existing.lastAccessedAt = Date.now();
      return existing;
    }
    if (existing && existing.error) {
      sessions.delete(videoId);
    }

    let pending = starting.get(videoId);
    if (!pending) {
      pending = startSession(videoId).finally(() => {
        starting.delete(videoId);
      });
      starting.set(videoId, pending);
    }
    return pending;
  }

  async function writeBufferSmoothly(res, buf, isClosed) {
    const SLICE = 64 * 1024;
    for (let offset = 0; offset < buf.length && !isClosed(); offset += SLICE) {
      const slice = buf.subarray(offset, Math.min(offset + SLICE, buf.length));
      if (!res.write(slice)) {
        await new Promise((resolve) => {
          const onDone = () => {
            res.removeListener('drain', onDone);
            res.removeListener('close', onDone);
            resolve();
          };
          res.once('drain', onDone);
          res.once('close', onDone);
        });
      }
    }
  }

  async function serveHttp(req, res, videoId, corsHeaders, abortController, isClosed) {
    const session = await getOrStartSession(videoId);
    session.lastAccessedAt = Date.now();

    const contentType = (session.mimeType || 'audio/webm').split(';')[0].trim();
    const rangeHeader = req.headers.range;

    let reqStart = 0;
    let reqEnd = null;
    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        if (match[1]) reqStart = Number(match[1]);
        if (match[2]) reqEnd = Number(match[2]);
      }
    }

    // If client requests a non-zero seek offset while download is still finishing, wait for completion
    if (reqStart > 0 && !session.complete) {
      while (!session.complete && !session.error && !isClosed()) {
        await session.waitForChange(abortController.signal, WAIT_TIMEOUT_MS);
      }
      if (session.error) throw session.error;
    }

    // Fast path: full song already in RAM -> serve exact 206 Partial Content / 200 OK
    if (session.complete && session.buffer) {
      const totalSize = session.buffer.length;
      if (reqStart >= totalSize) {
        res.writeHead(416, { ...corsHeaders, 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      const end = reqEnd !== null ? Math.min(reqEnd, totalSize - 1) : totalSize - 1;
      if (rangeHeader) {
        res.writeHead(206, {
          ...corsHeaders,
          'Content-Type': contentType,
          'Content-Length': String(end - reqStart + 1),
          'Content-Range': `bytes ${reqStart}-${end}/${totalSize}`,
          'Accept-Ranges': 'bytes',
        });
      } else {
        res.writeHead(200, {
          ...corsHeaders,
          'Content-Type': contentType,
          'Content-Length': String(totalSize),
          'Accept-Ranges': 'bytes',
        });
      }
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await writeBufferSmoothly(res, session.buffer.subarray(reqStart, end + 1), isClosed);
      if (!isClosed()) res.end();
      return;
    }

    // Progressive path: SABR still downloading -> stream 200 OK chunked immediately from byte 0
    res.writeHead(200, {
      ...corsHeaders,
      'Content-Type': contentType,
      'Accept-Ranges': 'none',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    let sentBytes = 0;
    while (!isClosed()) {
      if (session.complete && session.buffer) {
        if (sentBytes < session.buffer.length) {
          await writeBufferSmoothly(res, session.buffer.subarray(sentBytes), isClosed);
          sentBytes = session.buffer.length;
        }
        break;
      }

      if (sentBytes < session.totalBytes) {
        // Locate and flush newly arrived chunks without copying the whole track
        let cursor = 0;
        for (let i = 0; i < session.chunks.length && !isClosed(); i++) {
          const chunk = session.chunks[i];
          const chunkEnd = cursor + chunk.length;
          if (chunkEnd > sentBytes) {
            const sliceStart = Math.max(0, sentBytes - cursor);
            await writeBufferSmoothly(res, chunk.subarray(sliceStart), isClosed);
            sentBytes = chunkEnd;
          }
          cursor = chunkEnd;
        }
        continue;
      }

      if (session.error) {
        throw session.error;
      }

      await session.waitForChange(abortController.signal, WAIT_TIMEOUT_MS);
    }

    if (!isClosed()) res.end();
  }

  function evict(videoId) {
    const s = sessions.get(videoId);
    if (s) {
      sessions.delete(videoId);
      if (!s.complete) s.abort().catch(() => {});
    }
  }

  function destroyAll() {
    for (const s of sessions.values()) {
      if (!s.complete) s.abort().catch(() => {});
    }
    sessions.clear();
  }

  return {
    getOrStartSession,
    serveHttp,
    evict,
    destroyAll,
  };
}

module.exports = { createSabrAudioManager };
