import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { BG, buildURL, GOOG_API_KEY } from 'bgutils-js';

const INNERTUBE_API_BASE = 'https://www.youtube.com/youtubei/v1';
const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const WEB_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36';

export interface MintedPoTokens {
  visitorData: string;
  poToken: string;
  sessionPoToken: string;
}

type MinterInstance = Awaited<ReturnType<typeof BG.WebPoMinter.create>>;
type SignalOutput = Parameters<typeof BG.WebPoMinter.create>[1];

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) out[key] = value;
    }
  }
  return out;
}

async function capacitorFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  if (!Capacitor.isNativePlatform()) {
    return globalThis.fetch(input, init);
  }

  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  const method = (init?.method || 'GET').toUpperCase();
  const headers = normalizeHeaders(init?.headers);

  let data: string | undefined;
  if (typeof init?.body === 'string') {
    data = init.body;
  } else if (init?.body instanceof Uint8Array) {
    data = new TextDecoder().decode(init.body);
  } else if (init?.body instanceof ArrayBuffer) {
    data = new TextDecoder().decode(new Uint8Array(init.body));
  }

  const res = await CapacitorHttp.request({
    url,
    method,
    headers,
    data,
    responseType: 'text',
  });

  const bodyText =
    typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');

  return new Response(bodyText, {
    status: res.status,
    headers: res.headers,
  });
}

class CapacitorPoTokenManager {
  private visitorData: string | null = null;
  private sessionPoToken: string | null = null;
  private minter: MinterInstance | null = null;
  private expiresAt = 0;
  private initPromise: Promise<void> | null = null;
  private tokenCache = new Map<string, { poToken: string; expiresAt: number }>();

  private async fetchVisitorData(): Promise<string> {
    try {
      const res = await capacitorFetch(
        `${INNERTUBE_API_BASE}/visitor_id?prettyPrint=false`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': WEB_UA,
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: 'WEB',
                clientVersion: '2.20250301.00.00',
                hl: 'en',
                gl: 'US',
              },
            },
          }),
        }
      );

      if (res.ok) {
        const data = (await res.json()) as {
          responseContext?: { visitorData?: string };
        };
        const vd = data?.responseContext?.visitorData;
        if (typeof vd === 'string' && vd.length > 0) {
          return vd;
        }
      }
    } catch {
      // fall through to sw.js_data
    }

    const swRes = await capacitorFetch('https://www.youtube.com/sw.js_data', {
      headers: { 'User-Agent': WEB_UA },
    });
    if (!swRes.ok) {
      throw new Error(`Failed to fetch visitorData (HTTP ${swRes.status})`);
    }
    const raw = (await swRes.text()).replace(/^\)\]\}'\s*/, '');
    const parsed = JSON.parse(raw) as unknown[];
    const vd = (parsed?.[0] as any)?.[2]?.[0]?.[0]?.[13];
    if (typeof vd !== 'string' || !vd) {
      throw new Error('Unable to parse visitorData from YouTube');
    }
    return vd;
  }

  private async initialize(): Promise<void> {
    const visitorData = await this.fetchVisitorData();

    const bgChallenge = await BG.Challenge.create({
      fetch: capacitorFetch,
      globalObj: globalThis,
      identifier: visitorData,
      requestKey: REQUEST_KEY,
    });

    if (!bgChallenge) {
      throw new Error('BotGuard challenge creation returned empty');
    }

    const interpreterJs =
      bgChallenge.interpreterJavascript
        ?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (interpreterJs) {
      new Function(interpreterJs)();
    }

    const botguardClient = await BG.BotGuardClient.create({
      globalName: bgChallenge.globalName,
      globalObj: globalThis,
      program: bgChallenge.program,
    });

    const webPoSignalOutput: SignalOutput = [];
    const botguardResponse = await botguardClient.snapshot({
      webPoSignalOutput,
    });

    const itRes = await capacitorFetch(buildURL('GenerateIT', true), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json+protobuf',
        'X-Goog-Api-Key': GOOG_API_KEY,
        'X-User-Agent': 'grpc-web-javascript/0.1',
        Accept: '*/*',
      },
      body: JSON.stringify([REQUEST_KEY, botguardResponse]),
    });

    if (!itRes.ok) {
      throw new Error(`GenerateIT failed (HTTP ${itRes.status})`);
    }

    const itJson = (await itRes.json()) as [string?, number?];
    const integrityToken = itJson?.[0];
    const estimatedTtlSecs = Number(itJson?.[1] || 0);

    if (typeof integrityToken !== 'string' || !integrityToken) {
      throw new Error('GenerateIT returned no integrity token');
    }

    const minter = await BG.WebPoMinter.create(
      { integrityToken },
      webPoSignalOutput
    );
    const sessionPoToken = await minter.mintAsWebsafeString(visitorData);

    const ttlMs =
      Number.isFinite(estimatedTtlSecs) && estimatedTtlSecs > 600
        ? estimatedTtlSecs * 1000
        : DEFAULT_TTL_MS;

    this.visitorData = visitorData;
    this.sessionPoToken = sessionPoToken;
    this.minter = minter;
    this.expiresAt = Date.now() + ttlMs;
    this.tokenCache.clear();
  }

  private async ensureReady(): Promise<void> {
    const now = Date.now();
    if (
      this.visitorData &&
      this.sessionPoToken &&
      this.minter &&
      now < this.expiresAt - REFRESH_MARGIN_MS
    ) {
      return;
    }

    if (!this.initPromise) {
      this.initPromise = this.initialize().finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async getTokens(videoId?: string): Promise<MintedPoTokens | null> {
    try {
      await this.ensureReady();
      if (!this.visitorData || !this.sessionPoToken || !this.minter) {
        return null;
      }

      if (!videoId) {
        return {
          visitorData: this.visitorData,
          poToken: this.sessionPoToken,
          sessionPoToken: this.sessionPoToken,
        };
      }

      const cached = this.tokenCache.get(videoId);
      if (cached && cached.expiresAt > Date.now()) {
        return {
          visitorData: this.visitorData,
          poToken: cached.poToken,
          sessionPoToken: this.sessionPoToken,
        };
      }

      const contentPoToken = await this.minter.mintAsWebsafeString(videoId);

      if (this.tokenCache.size >= 100) {
        const oldest = this.tokenCache.keys().next().value;
        if (oldest !== undefined) this.tokenCache.delete(oldest);
      }
      this.tokenCache.set(videoId, {
        poToken: contentPoToken,
        expiresAt: Math.min(this.expiresAt, Date.now() + 30 * 60 * 1000),
      });

      return {
        visitorData: this.visitorData,
        poToken: contentPoToken,
        sessionPoToken: this.sessionPoToken,
      };
    } catch (err) {
      console.warn('[KaoStream][PoToken] Failed to mint PO token:', err);
      return null;
    }
  }

  invalidate(): void {
    this.visitorData = null;
    this.sessionPoToken = null;
    this.minter = null;
    this.expiresAt = 0;
    this.tokenCache.clear();
  }
}

export const poTokenManager = new CapacitorPoTokenManager();