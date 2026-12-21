const { BrowserWindow } = require('electron');

const INNERTUBE_API_BASE = 'https://www.youtube.com/youtubei/v1';
const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

class ElectronPoTokenManager {
  constructor() {
    this.win = null;
    this.visitorData = null;
    this.sessionPoToken = null;
    this.expiresAt = 0;
    this.initPromise = null;
    this.tokenCache = new Map();
  }

  async _fetchVisitorData() {
    try {
      const res = await fetch(`${INNERTUBE_API_BASE}/visitor_id?prettyPrint=false`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': BROWSER_UA,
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
      });
      if (res.ok) {
        const data = await res.json();
        const vd = data?.responseContext?.visitorData;
        if (typeof vd === 'string' && vd.length > 0) {
          return vd;
        }
      }
    } catch {
      // fall through to sw.js_data fallback
    }

    const swRes = await fetch('https://www.youtube.com/sw.js_data', {
      headers: { 'User-Agent': BROWSER_UA },
    });
    if (!swRes.ok) {
      throw new Error(`Failed to fetch visitorData (HTTP ${swRes.status})`);
    }
    const text = (await swRes.text()).replace(/^\)\]\}'\s*/, '');
    const parsed = JSON.parse(text);
    const vd = parsed?.[0]?.[2]?.[0]?.[0]?.[13];
    if (typeof vd !== 'string' || !vd) {
      throw new Error('Unable to parse visitorData from YouTube');
    }
    return vd;
  }

  async _ensureHiddenWindow() {
    if (this.win && !this.win.isDestroyed()) {
      return this.win;
    }

    const win = new BrowserWindow({
      show: false,
      width: 640,
      height: 360,
      webPreferences: {
        offscreen: true,
        contextIsolation: false,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.setUserAgent(BROWSER_UA);

    try {
      await win.loadURL('https://www.youtube.com/robots.txt');
    } catch {
      await win.loadURL('data:text/html,<!doctype html><html><head></head><body></body></html>');
    }

    this.win = win;
    return win;
  }

  async _initialize() {
    const bgutils = await import('bgutils-js');
    const { BG, buildURL, GOOG_API_KEY } = bgutils;

    const visitorData = await this._fetchVisitorData();
    const bgConfig = {
      fetch: globalThis.fetch.bind(globalThis),
      globalObj: {},
      identifier: visitorData,
      requestKey: REQUEST_KEY,
    };

    const bgChallenge = await BG.Challenge.create(bgConfig);
    if (!bgChallenge) {
      throw new Error('BotGuard challenge creation returned empty');
    }

    const interpreterJs =
      bgChallenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!interpreterJs) {
      throw new Error('BotGuard interpreter JavaScript missing from challenge');
    }

    const win = await this._ensureHiddenWindow();

    const runVmScript = `
      (async () => {
        const interpreterJs = ${JSON.stringify(interpreterJs)};
        const globalName = ${JSON.stringify(bgChallenge.globalName)};
        const program = ${JSON.stringify(bgChallenge.program)};

        (0, eval)(interpreterJs);

        const vm = window[globalName];
        if (!vm || typeof vm.a !== 'function') {
          throw new Error('BotGuard VM global not initialized: ' + globalName);
        }

        const vmFunctions = {};
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('BotGuard VM setup timed out')), 10000);
          try {
            vm.a(
              program,
              (asyncSnapshotFn) => {
                vmFunctions.asyncSnapshotFunction = asyncSnapshotFn;
                clearTimeout(timeout);
                resolve();
              },
              true,
              undefined,
              () => {},
              [[], []],
              undefined,
              false,
              undefined
            );
          } catch (err) {
            clearTimeout(timeout);
            reject(err);
          }
        });

        if (typeof vmFunctions.asyncSnapshotFunction !== 'function') {
          throw new Error('BotGuard asyncSnapshotFunction unavailable');
        }

        const webPoSignalOutput = [];
        const botguardResponse = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('BotGuard snapshot timed out')), 10000);
          try {
            vmFunctions.asyncSnapshotFunction(
              (response) => {
                clearTimeout(timeout);
                resolve(response);
              },
              [undefined, undefined, webPoSignalOutput, undefined]
            );
          } catch (err) {
            clearTimeout(timeout);
            reject(err);
          }
        });

        if (typeof webPoSignalOutput[0] !== 'function') {
          throw new Error('BotGuard did not return WebPO minter factory');
        }

        window.__kaoGetMinter = webPoSignalOutput[0];
        return botguardResponse;
      })();
    `;

    const botguardResponse = await win.webContents.executeJavaScript(runVmScript, true);
    if (typeof botguardResponse !== 'string' || !botguardResponse) {
      throw new Error('Empty BotGuard snapshot response');
    }

    const itUrl =
      typeof buildURL === 'function'
        ? buildURL('GenerateIT', true)
        : 'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT';

    const itRes = await fetch(itUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json+protobuf',
        'X-Goog-Api-Key': GOOG_API_KEY,
        'X-User-Agent': 'grpc-web-javascript/0.1',
        'User-Agent': BROWSER_UA,
        Accept: '*/*',
      },
      body: JSON.stringify([REQUEST_KEY, botguardResponse]),
    });

    if (!itRes.ok) {
      throw new Error(`GenerateIT failed (HTTP ${itRes.status})`);
    }

    const itJson = await itRes.json();
    const integrityToken = Array.isArray(itJson) ? itJson[0] : null;
    const estimatedTtlSecs = Array.isArray(itJson) ? Number(itJson[1] || 0) : 0;

    if (typeof integrityToken !== 'string' || !integrityToken) {
      throw new Error('GenerateIT returned no integrity token');
    }

    const initMinterScript = `
      (async () => {
        const b64 = ${JSON.stringify(integrityToken)};
        const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(normalized);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

        const mintFn = await window.__kaoGetMinter(bytes);
        if (typeof mintFn !== 'function') {
          throw new Error('WebPO minter factory returned invalid function');
        }
        window.__kaoMintFn = mintFn;

        const encodeB64Url = (u8) => {
          let str = '';
          for (let i = 0; i < u8.length; i++) str += String.fromCharCode(u8[i]);
          return btoa(str).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
        };
        window.__kaoMintWebsafe = async (identifier) => {
          const out = await window.__kaoMintFn(new TextEncoder().encode(identifier));
          if (!(out instanceof Uint8Array)) {
            throw new Error('Minter returned non-Uint8Array output');
          }
          return encodeB64Url(out);
        };

        return await window.__kaoMintWebsafe(${JSON.stringify(visitorData)});
      })();
    `;

    const sessionPoToken = await win.webContents.executeJavaScript(initMinterScript, true);

    const ttlMs =
      Number.isFinite(estimatedTtlSecs) && estimatedTtlSecs > 600
        ? estimatedTtlSecs * 1000
        : DEFAULT_TTL_MS;

    this.visitorData = visitorData;
    this.sessionPoToken = sessionPoToken;
    this.expiresAt = Date.now() + ttlMs;
    this.tokenCache.clear();
  }

  async _ensureReady() {
    const now = Date.now();
    if (
      this.visitorData &&
      this.sessionPoToken &&
      this.win &&
      !this.win.isDestroyed() &&
      now < this.expiresAt - REFRESH_MARGIN_MS
    ) {
      return;
    }

    if (!this.initPromise) {
      this.initPromise = this._initialize().finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async getTokens(videoId) {
    try {
      await this._ensureReady();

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

      const contentPoToken = await this.win.webContents.executeJavaScript(
        `window.__kaoMintWebsafe(${JSON.stringify(videoId)})`,
        true
      );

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
      console.warn('[KaoStream][PoToken] Failed to mint PO token:', err?.message || err);
      return null;
    }
  }

  invalidate() {
    this.visitorData = null;
    this.sessionPoToken = null;
    this.expiresAt = 0;
    this.tokenCache.clear();
  }

  destroy() {
    this.invalidate();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}

module.exports = new ElectronPoTokenManager();