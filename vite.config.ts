import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from 'node:zlib';
import ffmpegPath from 'ffmpeg-static';
import {
  AdminUserSummary,
  DbProviderRecord,
  DbWatchHistoryRecord,
  DbWatchlistRecord,
  StreamZDatabase,
} from './src/server/streamzDb';
import { globalCache } from './src/server/redisCacheEngine';
import {
  isSafePublicUrl,
  maskScryptPasswordHash,
  SlidingWindowRateLimiter,
} from './src/security/securityGuards';
import { WatchPartyHub } from './src/server/watchPartyHub';

let dbInstance: StreamZDatabase | null = null;
function getDb(): StreamZDatabase {
  if (!dbInstance) {
    dbInstance = new StreamZDatabase();
  }
  return dbInstance;
}

function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = 5 * 1024 * 1024,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let byteCount = 0;
    let overflowed = false;
    const onData = (chunk: Buffer) => {
      byteCount += chunk.byteLength;
      if (byteCount > maxBytes) {
        overflowed = true;
        req.removeListener('data', onData);
        try {
          req.destroy();
        } catch {
          // ignore
        }
        reject(new Error('Payload too large'));
        return;
      }
      raw += chunk.toString('utf8');
    };
    req.on('data', onData);
    req.on('end', () => {
      if (overflowed) return;
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Invalid JSON object payload'));
          return;
        }
        resolve(parsed as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function appendVaryHeader(res: ServerResponse, token: string): void {
  const existing = res.getHeader('Vary');
  const existingStr = Array.isArray(existing)
    ? existing.join(', ')
    : typeof existing === 'string'
      ? existing
      : '';
  const parts = existingStr
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
  }
  res.setHeader('Vary', parts.join(', '));
}

function acceptsContentEncoding(acceptEncodingHeader: string, encoding: 'br' | 'gzip'): boolean {
  if (!acceptEncodingHeader) return false;
  const clauses = acceptEncodingHeader.split(',');
  for (const rawClause of clauses) {
    const [namePart, ...params] = rawClause.trim().toLowerCase().split(';');
    if (namePart?.trim() !== encoding) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split('=');
      if (k?.trim() === 'q' && v !== undefined) {
        const parsed = Number.parseFloat(v.trim());
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
  req?: IncomingMessage,
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (k.toLowerCase() === 'vary') {
        for (const t of v.split(',').map((s) => s.trim()).filter(Boolean)) {
          appendVaryHeader(res, t);
        }
      } else {
        res.setHeader(k, v);
      }
    }
  }
  const serialized = JSON.stringify(data) ?? 'null';
  const rawBuf = Buffer.from(serialized, 'utf8');
  const isHead = (req?.method || (res as unknown as { req?: IncomingMessage }).req?.method) === 'HEAD';
  const acceptEncoding =
    req && typeof req.headers['accept-encoding'] === 'string'
      ? req.headers['accept-encoding']
      : '';

  if (rawBuf.byteLength >= 512) {
    appendVaryHeader(res, 'Accept-Encoding');
    if (acceptEncoding) {
      if (acceptsContentEncoding(acceptEncoding, 'br')) {
        const compressed = brotliCompressSync(rawBuf, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          },
        });
        res.setHeader('Content-Encoding', 'br');
        res.setHeader('Content-Length', String(compressed.byteLength));
        if (isHead) {
          res.end();
        } else {
          res.end(compressed);
        }
        return;
      }
      if (acceptsContentEncoding(acceptEncoding, 'gzip')) {
        const compressed = gzipSync(rawBuf, { level: 6 });
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(compressed.byteLength));
        if (isHead) {
          res.end();
        } else {
          res.end(compressed);
        }
        return;
      }
    }
  }

  res.setHeader('Content-Length', String(rawBuf.byteLength));
  if (isHead) {
    res.end();
  } else {
    res.end(rawBuf);
  }
}

/**
 * Real-Time Burst + Token-Bucket Stream Pacer for `/api/media-stream`:
 * - Flushes the first `initialBurstBytes` (~128 KB = ~18-22s of audio) immediately in 0ms
 *   so `<audio>` startup, seeks, and track switches achieve `canplay` instantaneously.
 * - Thereafter paces output at ~1.22x real-time while honoring downstream TCP backpressure
 *   so FFmpeg never dumps 80-115 MB of future unplayed audio across Render's 5 GB monthly budget!
 */
export function createRealTimeBurstPacer(
  initialBurstBytes: number,
  sustainedBytesPerSec: number,
): Transform {
  let availableTokens = initialBurstBytes;
  const maxBucketBytes = Math.max(initialBurstBytes, sustainedBytesPerSec * 6);
  let lastRefillMs = Date.now();
  const pendingQueue: Buffer[] = [];
  let queuedBytes = 0;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCallback: (() => void) | null = null;
  let downstreamPaused = false;
  let isPumping = false;

  const refillTokens = () => {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - lastRefillMs) / 1000);
    lastRefillMs = now;
    if (elapsedSec > 0) {
      availableTokens = Math.min(
        maxBucketBytes,
        availableTokens + elapsedSec * sustainedBytesPerSec,
      );
    }
  };

  const pumpQueue = (stream: Transform) => {
    if (isPumping || stream.destroyed) return;
    isPumping = true;
    try {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      refillTokens();

      while (!downstreamPaused && pendingQueue.length > 0 && availableTokens >= 1024) {
        const head = pendingQueue[0]!;
        const sendLen = Math.min(head.byteLength, Math.floor(availableTokens));
        if (sendLen <= 0) break;

        let canContinue = true;
        if (sendLen === head.byteLength) {
          pendingQueue.shift();
          availableTokens -= sendLen;
          queuedBytes = Math.max(0, queuedBytes - sendLen);
          canContinue = stream.push(head);
        } else {
          const slice = head.subarray(0, sendLen);
          pendingQueue[0] = head.subarray(sendLen);
          availableTokens -= sendLen;
          queuedBytes = Math.max(0, queuedBytes - sendLen);
          canContinue = stream.push(slice);
        }
        if (stream.destroyed) return;
        if (!canContinue) {
          downstreamPaused = true;
          break;
        }
      }

      // Release upstream FFmpeg stdout backpressure once RAM queue drops below 256 KB
      if (!downstreamPaused && pendingCallback && queuedBytes < 256 * 1024) {
        const cb = pendingCallback;
        pendingCallback = null;
        cb();
        if (stream.destroyed) return;
      }

      if (!drainTimer && !downstreamPaused && pendingQueue.length > 0 && !stream.destroyed) {
        drainTimer = setTimeout(() => pumpQueue(stream), 80);
      }
    } finally {
      isPumping = false;
    }
  };

  return new Transform({
    read() {
      if (downstreamPaused) {
        downstreamPaused = false;
        pumpQueue(this);
      }
    },
    transform(chunk: Buffer, _encoding, callback) {
      pendingQueue.push(chunk);
      queuedBytes += chunk.byteLength;
      if (queuedBytes >= 256 * 1024 || downstreamPaused) {
        pendingCallback = callback;
      } else {
        callback();
      }
      pumpQueue(this);
    },
    flush(callback) {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      while (pendingQueue.length > 0 && !this.destroyed) {
        this.push(pendingQueue.shift()!);
      }
      queuedBytes = 0;
      callback();
    },
    destroy(err, callback) {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      pendingQueue.length = 0;
      queuedBytes = 0;
      if (pendingCallback) {
        const cb = pendingCallback;
        pendingCallback = null;
        cb();
      }
      callback(err);
    },
  });
}

function extractBearerToken(req: IncomingMessage, parsedUrl?: URL): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const urlObj = parsedUrl || new URL(req.url || '', 'http://localhost');
  const queryToken = urlObj.searchParams.get('token')?.trim();
  if (queryToken) {
    return queryToken;
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string' && cookieHeader.includes('streamz_session=')) {
    const match = cookieHeader.match(/(?:^|;\s*)streamz_session=([^;]+)/);
    if (match && match[1]) {
      return decodeURIComponent(match[1].trim());
    }
  }
  return null;
}

function getClientIp(req: IncomingMessage): string {
  return req.socket?.remoteAddress || '127.0.0.1';
}

function redactAdminUser(u: AdminUserSummary): AdminUserSummary {
  return {
    ...u,
    passwordHash: maskScryptPasswordHash(u.passwordHash),
  };
}

function redactAdminUsers(users: AdminUserSummary[]): AdminUserSummary[] {
  return users.map(redactAdminUser);
}

/**
 * Checks whether a target URL is a valid Stremio JSON endpoint and whether it is safe for
 * unauthenticated Discover-page browsing (`/manifest.json` or `/catalog/`).
 */
export function evaluateStremioProxyUrlPolicy(
  rawUrl: string,
  isAuthenticated: boolean,
): { allowed: boolean; statusCode: number; reason: string } {
  if (!rawUrl || !isSafePublicUrl(rawUrl, false)) {
    return {
      allowed: false,
      statusCode: 400,
      reason: 'Invalid or blocked target URL',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, statusCode: 400, reason: 'Malformed target URL' };
  }

  const pathname = parsed.pathname;
  const isManifest = pathname.endsWith('/manifest.json');
  const isCatalog = pathname.includes('/catalog/') && pathname.endsWith('.json');
  const isMeta = pathname.includes('/meta/') && pathname.endsWith('.json');
  const isStream = pathname.includes('/stream/') && pathname.endsWith('.json');
  const isSubtitles = pathname.includes('/subtitles/') && pathname.endsWith('.json');
  const isAddonCollection =
    parsed.hostname === 'api.strem.io' && pathname.endsWith('/addonscollection.json');

  if (
    !isManifest &&
    !isCatalog &&
    !isMeta &&
    !isStream &&
    !isSubtitles &&
    !isAddonCollection
  ) {
    return {
      allowed: false,
      statusCode: 403,
      reason: 'Blocked non-Stremio resource path on Stremio proxy.',
    };
  }

  // Unauthenticated visitors on the Discover page may only load manifests & public catalogs
  if (!isAuthenticated && !isManifest && !isCatalog) {
    return {
      allowed: false,
      statusCode: 401,
      reason: 'Authentication required to fetch streams, subtitles, or item metadata.',
    };
  }

  return { allowed: true, statusCode: 200, reason: 'OK' };
}

const LANGUAGE_NAMES: Record<string, string> = {
  hin: 'Hindi',
  hi: 'Hindi',
  eng: 'English',
  en: 'English',
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  mal: 'Malayalam',
  ml: 'Malayalam',
  kan: 'Kannada',
  kn: 'Kannada',
  ben: 'Bengali',
  bn: 'Bengali',
  mar: 'Marathi',
  mr: 'Marathi',
  pan: 'Punjabi',
  pa: 'Punjabi',
  jpn: 'Japanese',
  ja: 'Japanese',
  kor: 'Korean',
  ko: 'Korean',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pt: 'Portuguese',
  rus: 'Russian',
  ru: 'Russian',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  ara: 'Arabic',
  ar: 'Arabic',
  tur: 'Turkish',
  tr: 'Turkish',
  tha: 'Thai',
  th: 'Thai',
  ind: 'Indonesian',
  id: 'Indonesian',
  und: 'Original / Default',
};

const resolvedUrlCache = new Map<
  string,
  {
    url: string;
    unreachable: boolean;
    supportsByteRange: boolean;
    reachedTarget: boolean;
    expiresAt: number;
  }
>();

export interface UnwrappedStreamTarget {
  url: string;
  unreachable: boolean;
  supportsByteRange: boolean;
  reachedTarget: boolean;
}

/**
 * Follows redirects up to 5 hops and unwraps intermediate link-generator pages
 * (such as HubCloud `cryptonewz.online/dl.php?link=https://video-downloads.googleusercontent.com/...`)
 * into the underlying direct media stream URL, while verifying `206 Partial Content` byte-range seekability.
 * Validates every hop against `isSafePublicUrl` to block 302 redirect SSRF attacks.
 */
export async function unwrapMediaStreamUrlWithStatus(
  initialUrl: string,
  hopTimeoutMs = 14000,
): Promise<UnwrappedStreamTarget> {
  if (!isSafePublicUrl(initialUrl, false)) {
    throw new Error('Blocked unsafe stream URL');
  }

  const cached = resolvedUrlCache.get(initialUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      url: cached.url,
      unreachable: cached.unreachable,
      supportsByteRange: cached.supportsByteRange,
      reachedTarget: cached.reachedTarget,
    };
  }

  let current = initialUrl;
  let reachedReachableTarget = false;
  let verifiedFinalTarget = false;
  let unreachable = false;
  let supportsByteRange = true;
  for (let hop = 0; hop < 5; hop++) {
    if (!isSafePublicUrl(current, false)) {
      throw new Error('Blocked unsafe redirect target');
    }

    // Check if current URL itself has a ?d=https://..., ?link=https://..., or ?url=https://... query parameter.
    // Always enforce SSRF checks on embedded URLs, and only shortcut-unwrap non-`/extract/` wrapper paths
    // so multi-index `/extract/?index=...&url=...` endpoints resolve via their true HTTP 302 Location!
    try {
      const parsedCurrent = new URL(current);
      const embeddedLink =
        parsedCurrent.searchParams.get('d') ||
        parsedCurrent.searchParams.get('link') ||
        parsedCurrent.searchParams.get('url');
      if (embeddedLink && /^https?:\/\//i.test(embeddedLink)) {
        if (!isSafePublicUrl(embeddedLink, false)) {
          throw new Error('Blocked unsafe embedded redirect target');
        }
        if (!parsedCurrent.pathname.toLowerCase().includes('/extract/')) {
          current = embeddedLink;
          reachedReachableTarget = true;
          continue;
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Blocked unsafe')) {
        throw err;
      }
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), hopTimeoutMs);
      const isPixelDrainHost = current.toLowerCase().includes('pixeldrain.');
      const resp = await fetch(current, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          Range: 'bytes=0-1',
          ...(isPixelDrainHost
            ? {
                'Sec-Fetch-Dest': 'video',
                'Sec-Fetch-Mode': 'no-cors',
                'Sec-Fetch-Site': 'cross-site',
              }
            : {}),
        },
        redirect: 'manual',
        signal: controller.signal,
      });
      clearTimeout(timer);
      await resp.body?.cancel().catch(() => {});

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        const nextUrl = new URL(loc, current).toString();
        if (!isSafePublicUrl(nextUrl, false)) {
          throw new Error('Blocked unsafe redirect target');
        }
        const parsedNext = new URL(nextUrl);
        const embedded =
          parsedNext.searchParams.get('d') ||
          parsedNext.searchParams.get('link') ||
          parsedNext.searchParams.get('url');
        if (embedded && /^https?:\/\//i.test(embedded)) {
          if (!isSafePublicUrl(embedded, false)) {
            throw new Error('Blocked unsafe redirect target');
          }
          if (!parsedNext.pathname.toLowerCase().includes('/extract/')) {
            current = embedded;
            reachedReachableTarget = true;
            continue;
          }
        }
        current = nextUrl;
        reachedReachableTarget = true;
        if (
          parsedNext.searchParams.has('X-Amz-Signature') ||
          parsedNext.hostname.endsWith('.r2.cloudflarestorage.com')
        ) {
          verifiedFinalTarget = true;
          break;
        }
        continue;
      }
      const respCt = (resp.headers.get('content-type') || '').toLowerCase();
      const contentRange = resp.headers.get('content-range') || '';
      const isM3u8Target =
        respCt.includes('mpegurl') || /\.m3u8(\?|$)|\/hls\/|\/playlist\//i.test(current);
      if (resp.status >= 200 && resp.status < 300) {
        if (respCt.includes('text/html')) {
          unreachable = true;
        } else {
          reachedReachableTarget = true;
          verifiedFinalTarget = true;
          unreachable = false;
          supportsByteRange =
            isM3u8Target || resp.status === 206 || Boolean(contentRange);
        }
      } else if (resp.status === 405 || resp.status === 416) {
        reachedReachableTarget = true;
        verifiedFinalTarget = true;
        unreachable = false;
      } else if (resp.status >= 400) {
        unreachable = true;
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Blocked unsafe')) {
        throw err;
      }
      // Do not mark a stream permanently unreachable/Offline in cache merely because a hop timed out
      break;
    }
  }

  if (!isSafePublicUrl(current, false)) {
    throw new Error('Blocked unsafe redirect target');
  }

  if (/\/signin\.mp4(\?|$)/i.test(current)) {
    unreachable = true;
  }

  if (current !== initialUrl || reachedReachableTarget || unreachable) {
    resolvedUrlCache.set(initialUrl, {
      url: current,
      unreachable,
      supportsByteRange,
      reachedTarget: verifiedFinalTarget,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
  }
  return {
    url: current,
    unreachable,
    supportsByteRange,
    reachedTarget: verifiedFinalTarget,
  };
}

export async function unwrapMediaStreamUrl(initialUrl: string): Promise<string> {
  const res = await unwrapMediaStreamUrlWithStatus(initialUrl);
  return res.url;
}

/**
 * Internal loopback HTTP range-forwarding gateway (`http://127.0.0.1:<port>/media/<id>`).
 *
 * Why this is essential on Linux cloud containers (Render / Railway / Docker):
 * `ffmpeg-static` on Linux x64 (`ffmpeg-7.0.2-amd64-static`) is statically linked against Debian 10 `glibc 2.28`,
 * which dynamically `dlopen()`s `libnss_dns.so.2` when resolving DNS hostnames (`getaddrinfo`).
 * On modern Linux containers (`glibc 2.35+`), `libnss_dns` was merged into `libc.so.6` with a different ABI,
 * causing `ffmpeg-static` to fail with `Failed to resolve hostname` on every remote URL while working on macOS.
 *
 * By pointing `ffmpeg -i` at `http://127.0.0.1:<port>/media/<token>` (numeric IPv4 loopback), `ffmpeg` never
 * calls `getaddrinfo()` or GnuTLS, while Node.js handles DNS resolution, TLS SNI (Cloudflare R2 / Workers),
 * safe 302 redirects, and full `Range: bytes=...` seeking for `.mkv`, `.mp4`, and `.m3u8` streams.
 */
const loopbackMediaRegistry = new Map<string, { url: string; expiresAt: number }>();
let loopbackGatewayPort: number | null = null;
let loopbackGatewayInitPromise: Promise<number> | null = null;

// Persistent Keep-Alive Connection Pools for Loopback Media Gateway:
// Reuses warm TCP + TLS sockets across FFmpeg / FFprobe HTTP Range seeks (header -> MKV Cues / MP4 moov -> cluster),
// eliminating 300ms-800ms DNS + TLS handshakes on every internal container seek.
const keepAliveHttpAgent = new HttpAgent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 30_000,
});
const keepAliveHttpsAgent = new HttpsAgent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 30_000,
});

function registerLoopbackTarget(targetUrl: string): string {
  const now = Date.now();
  if (loopbackMediaRegistry.size > 500) {
    for (const [k, v] of loopbackMediaRegistry.entries()) {
      if (v.expiresAt <= now) loopbackMediaRegistry.delete(k);
    }
  }
  const id = randomBytes(12).toString('hex');
  loopbackMediaRegistry.set(id, {
    url: targetUrl,
    expiresAt: now + 2 * 60 * 60 * 1000, // 2 hours
  });
  return id;
}

function forwardLoopbackMediaRequest(
  targetUrl: string,
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  gatewayPort: number,
  hop = 0,
): void {
  if (hop > 5 || !isSafePublicUrl(targetUrl, false)) {
    if (!clientRes.headersSent) {
      clientRes.statusCode = 400;
      clientRes.end('Blocked or excessive upstream redirect');
    }
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    if (!clientRes.headersSent) {
      clientRes.statusCode = 400;
      clientRes.end('Invalid upstream URL');
    }
    return;
  }

  const isHttps = parsed.protocol === 'https:';
  const reqFn = isHttps ? httpsRequest : httpRequest;

  const upHeaders: Record<string, string> = {
    'User-Agent':
      (typeof clientReq.headers['user-agent'] === 'string' &&
        clientReq.headers['user-agent']) ||
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    Accept: '*/*',
    Connection: 'keep-alive',
  };
  if (typeof clientReq.headers.range === 'string') {
    upHeaders.Range = clientReq.headers.range;
  }

  const upReq = reqFn(
    {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: clientReq.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upHeaders,
      agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent,
      ...(isHttps ? { servername: parsed.hostname } : {}),
      timeout: 25_000,
    },
    (upRes) => {
      const status = upRes.statusCode || 502;
      if (status >= 300 && status < 400 && upRes.headers.location) {
        upRes.resume();
        try {
          let nextUrl = new URL(upRes.headers.location, targetUrl).toString();
          const parsedNext = new URL(nextUrl);
          const embedded = !parsedNext.pathname.toLowerCase().includes('/extract/')
            ? parsedNext.searchParams.get('d') ||
              parsedNext.searchParams.get('link') ||
              parsedNext.searchParams.get('url')
            : null;
          if (embedded && /^https?:\/\//i.test(embedded)) {
            nextUrl = embedded;
          }
          forwardLoopbackMediaRequest(
            nextUrl,
            clientReq,
            clientRes,
            gatewayPort,
            hop + 1,
          );
        } catch {
          if (!clientRes.headersSent) {
            clientRes.statusCode = 502;
            clientRes.end('Invalid redirect location');
          }
        }
        return;
      }

      const contentType = String(upRes.headers['content-type'] || '').toLowerCase();
      const isM3u8 =
        parsed.pathname.toLowerCase().endsWith('.m3u8') ||
        contentType.includes('mpegurl');

      if (isM3u8 && status === 200 && clientReq.method !== 'HEAD') {
        const chunks: Buffer[] = [];
        let totalLen = 0;
        upRes.on('data', (chunk: Buffer) => {
          totalLen += chunk.length;
          if (totalLen <= 2 * 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        upRes.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          const rewritten = rawText
            .split(/\r?\n/)
            .map((line) => {
              const trimmed = line.trim();
              if (!trimmed) return line;
              if (trimmed.startsWith('#')) {
                return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
                  try {
                    const abs = new URL(uri, targetUrl).toString();
                    if (!isSafePublicUrl(abs, false)) return _m;
                    const cid = registerLoopbackTarget(abs);
                    return `URI="http://127.0.0.1:${gatewayPort}/media/${cid}.m3u8"`;
                  } catch {
                    return _m;
                  }
                });
              }
              try {
                const abs = new URL(trimmed, targetUrl).toString();
                if (!isSafePublicUrl(abs, false)) return line;
                const cid = registerLoopbackTarget(abs);
                const ext = abs.toLowerCase().includes('.m3u8') ? '.m3u8' : '.ts';
                return `http://127.0.0.1:${gatewayPort}/media/${cid}${ext}`;
              } catch {
                return line;
              }
            })
            .join('\n');
          const buf = Buffer.from(rewritten, 'utf8');
          if (!clientRes.headersSent) {
            clientRes.statusCode = 200;
            clientRes.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            clientRes.setHeader('Content-Length', String(buf.length));
            clientRes.end(buf);
          }
        });
        upRes.on('error', () => {
          if (!clientRes.headersSent) {
            clientRes.statusCode = 502;
            clientRes.end();
          } else {
            clientRes.destroy();
          }
        });
        return;
      }

      if (!clientRes.headersSent) {
        clientRes.statusCode = status;
        for (const h of [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
        ]) {
          const val = upRes.headers[h];
          if (val !== undefined) {
            clientRes.setHeader(h, val);
          }
        }
      }

      upRes.pipe(clientRes);
      upRes.on('error', () => {
        clientRes.destroy();
      });
    },
  );

  upReq.on('timeout', () => {
    upReq.destroy(new Error('Upstream socket timeout'));
  });
  upReq.on('error', () => {
    if (!clientRes.headersSent) {
      clientRes.statusCode = 502;
      clientRes.end('Upstream connection failed');
    } else {
      clientRes.destroy();
    }
  });

  clientReq.on('close', () => {
    if (!upReq.destroyed) {
      upReq.destroy();
    }
  });

  upReq.end();
}

async function ensureLoopbackMediaGateway(): Promise<number> {
  if (loopbackGatewayPort !== null) {
    return loopbackGatewayPort;
  }
  if (loopbackGatewayInitPromise) {
    return loopbackGatewayInitPromise;
  }

  loopbackGatewayInitPromise = new Promise<number>((resolve, reject) => {
    const srv = createHttpServer((req, res) => {
      const urlPath = (req.url || '').split('?')[0];
      const match = urlPath.match(/^\/media\/([0-9a-f]{24})(?:\.[a-z0-9]+)?$/i);
      if (!match) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const entry = loopbackMediaRegistry.get(match[1].toLowerCase());
      if (!entry || entry.expiresAt <= Date.now()) {
        loopbackMediaRegistry.delete(match[1].toLowerCase());
        res.statusCode = 404;
        res.end('Expired or unknown stream token');
        return;
      }
      forwardLoopbackMediaRequest(
        entry.url,
        req,
        res,
        loopbackGatewayPort || 80,
        0,
      );
    });

    srv.on('error', (err) => {
      loopbackGatewayInitPromise = null;
      reject(err);
    });

    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object' && addr.port) {
        loopbackGatewayPort = addr.port;
        srv.unref();
        resolve(addr.port);
      } else {
        reject(new Error('Failed to bind loopback media gateway'));
      }
    });
  });

  return loopbackGatewayInitPromise;
}

async function createLoopbackMediaUrl(resolvedUrl: string): Promise<string> {
  const port = await ensureLoopbackMediaGateway();
  const id = registerLoopbackTarget(resolvedUrl);
  const ext = resolvedUrl.toLowerCase().includes('.m3u8') ? '.m3u8' : '';
  return `http://127.0.0.1:${port}/media/${id}${ext}`;
}

/**
 * Fetches JSON from an upstream Stremio addon while validating every HTTP redirect hop
 * against `isSafePublicUrl` to prevent 302 redirect SSRF attacks.
 */
async function safeUpstreamJsonFetch(targetUrl: string): Promise<unknown> {
  let currentUrl = targetUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 28000);

  const emptyGracefulFallback = (url: string): unknown | null => {
    if (url.includes('/subtitles/')) return { subtitles: [] };
    if (url.includes('/stream/')) return { streams: [] };
    if (url.includes('/meta/')) return { meta: null };
    return null;
  };

  try {
    for (let hop = 0; hop < 4; hop++) {
      if (!isSafePublicUrl(currentUrl, false)) {
        throw new Error('Blocked unsafe redirect target');
      }
      const upstream = await fetch(currentUrl, {
        headers: {
          Accept: 'application/json',
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (upstream.status >= 300 && upstream.status < 400) {
        const loc = upstream.headers.get('location');
        if (!loc) {
          throw new Error(`Upstream redirect missing Location header`);
        }
        const nextUrl = new URL(loc, currentUrl).toString();
        if (!isSafePublicUrl(nextUrl, false)) {
          throw new Error('Blocked unsafe redirect target');
        }
        currentUrl = nextUrl;
        continue;
      }

      if (upstream.status === 404 && currentUrl.endsWith('/stremio/manifest.json')) {
        const rootManifestUrl = currentUrl.replace(
          /\/stremio\/manifest\.json$/i,
          '/manifest.json',
        );
        if (isSafePublicUrl(rootManifestUrl, false)) {
          currentUrl = rootManifestUrl;
          continue;
        }
      }

      if (!upstream.ok) {
        const fallback = emptyGracefulFallback(currentUrl);
        if (fallback !== null) {
          return fallback;
        }
        throw new Error(`Upstream HTTP ${upstream.status}`);
      }
      return await upstream.json();
    }
    throw new Error('Too many upstream redirects');
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Blocked unsafe')) {
      throw err;
    }
    const fallback = emptyGracefulFallback(currentUrl);
    if (fallback !== null) {
      return fallback;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbedAudioTrack {
  audioIndex: number;
  streamIndex: number;
  langCode: string;
  langName: string;
  codec: string;
  channels: string;
  title?: string;
  label: string;
}

export interface MediaProbeResult {
  resolvedUrl: string;
  durationSec: number;
  videoCodec: string;
  audioTracks: ProbedAudioTrack[];
  unreachable?: boolean;
  supportsByteRange?: boolean;
}

function parseFfmpegProbeOutput(stderr: string, resolvedUrl: string): MediaProbeResult {
  let durationSec = 0;
  const durMatch = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (durMatch) {
    durationSec =
      Number(durMatch[1]) * 3600 +
      Number(durMatch[2]) * 60 +
      Number(durMatch[3]);
  }

  let videoCodec = 'h264';
  const vidMatch = stderr.match(/Stream #0:\d+[^\n]*Video:\s*([a-zA-Z0-9_]+)/);
  if (vidMatch) {
    videoCodec = vidMatch[1].toLowerCase();
  }

  const audioTracks: ProbedAudioTrack[] = [];
  const lines = stderr.split('\n');
  let currentAudio: ProbedAudioTrack | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const streamMatch = line.match(
      /Stream #0:(\d+)(?:\(([a-zA-Z0-9_-]+)\))?[^\n]*Audio:\s*([a-zA-Z0-9_]+)(?:[^,]*,\s*\d+\s*Hz,\s*([^,]+))?/,
    );
    if (streamMatch) {
      const streamIndex = Number(streamMatch[1]);
      const rawLang = (streamMatch[2] || 'und').toLowerCase();
      const codec = (streamMatch[3] || 'audio').toUpperCase();
      const channels = (streamMatch[4] || 'stereo').trim();
      const langName =
        LANGUAGE_NAMES[rawLang] || rawLang.toUpperCase();
      const audioIndex = audioTracks.length;

      currentAudio = {
        audioIndex,
        streamIndex,
        langCode: rawLang,
        langName,
        codec,
        channels,
        label: `${langName} (${codec} ${channels})`,
      };
      audioTracks.push(currentAudio);
      continue;
    }

    // Stop attaching metadata if another Stream # starts
    if (/^\s*Stream #0:/.test(line)) {
      currentAudio = null;
      continue;
    }

    if (currentAudio) {
      const titleMatch = line.match(/^\s*title\s*:\s*(.+)$/i);
      if (titleMatch) {
        const cleanTitle = titleMatch[1].trim();
        if (cleanTitle && !cleanTitle.toLowerCase().includes('hdhub4u')) {
          currentAudio.title = cleanTitle;
          currentAudio.label = `${currentAudio.langName} — ${cleanTitle} (${currentAudio.codec})`;
        }
      }
    }
  }

  // Sort probed audio tracks: Hindi first (priority 0), then English (priority 1), then any other language (priority 2)
  // while preserving each track's true FFmpeg `audioIndex` for `-map 0:a:${audioIndex}`
  const getLangPriority = (t: ProbedAudioTrack): number => {
    const code = (t.langCode || '').toLowerCase();
    const text = `${t.langName} ${t.title || ''} ${t.label}`.toLowerCase();
    if (code === 'hin' || code === 'hi' || /\b(hindi|hin)\b/i.test(text)) return 0;
    if (code === 'eng' || code === 'en' || /\b(english|eng)\b/i.test(text)) return 1;
    return 2;
  };
  audioTracks.sort((a, b) => {
    const pA = getLangPriority(a);
    const pB = getLangPriority(b);
    if (pA !== pB) return pA - pB;
    return a.audioIndex - b.audioIndex;
  });

  return {
    resolvedUrl,
    durationSec,
    videoCodec,
    audioTracks,
  };
}

export interface MiddlewareContainer {
  use: (
    route: string,
    handler: (req: IncomingMessage, res: ServerResponse, next?: () => void) => void | Promise<void>,
  ) => void;
}

const MAX_ACTIVE_STREAMS_PER_USER = 4;

export function registerStreamzApiMiddlewares(
  rawMiddlewares: MiddlewareContainer,
  customDb?: StreamZDatabase,
  customRateLimiter?: SlidingWindowRateLimiter,
): void {
  const activeDb = () => customDb || getDb();
  const authLimiter = customRateLimiter || new SlidingWindowRateLimiter(5, 60_000);
  const watchPartyJoinLimiter = new SlidingWindowRateLimiter(12, 60_000);
  const watchPartyCreateLimiter = new SlidingWindowRateLimiter(10, 60_000);
  const watchPartyRateLimiter = new SlidingWindowRateLimiter(120, 60_000);
  const watchPartySseFailLimiter = new SlidingWindowRateLimiter(15, 60_000);
  const watchPartyHub = new WatchPartyHub();
  const userIdentityCache = new Map<
    number,
    { displayName: string; avatarColor: string; cachedAtMs: number }
  >();
  const activeUserFfmpegStreams = new Map<number, Set<ChildProcess>>();

  const getCachedUserIdentity = (
    userId: number,
  ): { displayName: string; avatarColor: string } => {
    const now = Date.now();
    const cached = userIdentityCache.get(userId);
    if (cached && now - cached.cachedAtMs < 5 * 60_000) {
      return cached;
    }
    const basic = activeDb().getUserBasicProfile(userId);
    const entry = {
      displayName: basic?.displayName || `Viewer ${userId}`,
      avatarColor: basic?.avatarColor || '#E11D48',
      cachedAtMs: now,
    };
    userIdentityCache.set(userId, entry);
    return entry;
  };

  const resolveUserIdWithCloudSync = async (
    token?: string | null,
  ): Promise<number | null> => {
    if (!token) return null;
    // Fast local in-memory sessionCache / WAL check first (0 Turso reads on active sessions & heartbeats!)
    let uid = activeDb().resolveUserIdFromToken(token);
    if (uid) return uid;
    await activeDb().ensureHydratedFromTursoCloud();
    uid = activeDb().resolveUserIdFromToken(token);
    if (uid) return uid;
    await activeDb().ensureHydratedFromTursoCloud(true);
    uid = activeDb().resolveUserIdFromToken(token);
    return uid;
  };

  // Wrap every registered API route with CORS & OPTIONS preflight handling for trusted frontend origins
  const middlewares: MiddlewareContainer = {
    use(route, handler) {
      rawMiddlewares.use(route, (req, res, next) => {
        const reqOrigin = req.headers.origin;
        const configuredOrigin = (process.env.FRONTEND_ORIGIN || '').trim();
        if (
          typeof reqOrigin === 'string' &&
          (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin) ||
            /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(reqOrigin) ||
            /^https:\/\/[a-z0-9-]+\.hf\.space$/i.test(reqOrigin) ||
            /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/i.test(reqOrigin) ||
            /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(reqOrigin) ||
            reqOrigin.includes('ngrok-free.dev') ||
            (configuredOrigin && reqOrigin === configuredOrigin))
        ) {
          res.setHeader('Access-Control-Allow-Origin', reqOrigin);
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
          res.setHeader(
            'Access-Control-Allow-Headers',
            'Content-Type, Authorization, Range, Accept',
          );
          res.setHeader('Access-Control-Allow-Credentials', 'true');
          res.setHeader('Vary', 'Origin');
        }
        if (req.method === 'OPTIONS') {
          res.statusCode = 204;
          res.end();
          return;
        }
        return handler(req, res, next);
      });
    },
  };

  // 0. Commercial-Grade SQLite WAL User Auth, Password Change & Admin RBAC Endpoints
  // Ephemeral In-Memory Watch Party Real-Time SSE + Action Endpoints (0 DB writes, 0 video bytes)
  middlewares.use('/api/watch-party/events', async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const sseFailKey = `wp-sse:${getClientIp(req)}`;
    const sseRate = watchPartySseFailLimiter.check(sseFailKey);
    if (!sseRate.allowed) {
      sendJson(
        res,
        429,
        { error: `Too many connection attempts. Retry in ${sseRate.retryAfterSec}s.` },
        { 'Retry-After': String(sseRate.retryAfterSec) },
      );
      return;
    }
    try {
      const urlObj = new URL(req.url || '', 'http://localhost');
      const code = urlObj.searchParams.get('code') || '';
      const ticket = urlObj.searchParams.get('ticket') || '';

      const { detach } = watchPartyHub.attachSseClient({
        code,
        ticket,
        res,
      });

      const pingTimer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': ping\n\n');
          } catch {
            // Cleaned up below
          }
        }
      }, 20_000);
      pingTimer.unref?.();

      const cleanup = () => {
        clearInterval(pingTimer);
        detach();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('finish', cleanup);
      res.on('error', cleanup);
    } catch (err) {
      watchPartySseFailLimiter.recordFailure(sseFailKey);
      if (!res.headersSent) {
        // Return uniform 401 for missing room or invalid ticket (no room-existence oracle)
        sendJson(res, 401, {
          error: 'Unauthorized Watch Party event stream.',
        });
      } else if (!res.writableEnded) {
        try {
          res.write(
            `event: party-error\ndata: ${JSON.stringify({
              error: err instanceof Error ? err.message : 'Watch Party ended',
            })}\n\n`,
          );
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });

  middlewares.use('/api/watch-party', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Please sign in to use Watch Party.' });
      return;
    }

    try {
      const body = await readJsonBody<{
        action?: unknown;
        code?: string;
        viewerKey?: string;
        media?: unknown;
        episode?: unknown;
        preferredProviderCategory?: string;
        preferredStreamName?: string;
        positionSec?: number;
        isPlaying?: boolean;
        playbackSpeed?: number;
        event?: string;
        viewerStatus?: string;
        controlMode?: string;
        text?: string;
        emoji?: string;
      }>(req, 64 * 1024);

      const action =
        typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
      const identity = getCachedUserIdentity(userId);

      if (action === 'create') {
        const createKey = `wp-create:${userId}`;
        const createCheck = watchPartyCreateLimiter.check(createKey);
        if (!createCheck.allowed) {
          sendJson(
            res,
            429,
            {
              error: `Too many rooms created recently. Please wait ${createCheck.retryAfterSec}s.`,
            },
            { 'Retry-After': String(createCheck.retryAfterSec) },
          );
          return;
        }
        watchPartyCreateLimiter.recordFailure(createKey);
        const created = watchPartyHub.createRoom({
          userId,
          displayName: identity.displayName,
          avatarColor: identity.avatarColor,
          clientViewerKey: body.viewerKey,
          media: body.media,
          episode: body.episode,
          preferredProviderCategory: body.preferredProviderCategory,
          preferredStreamName: body.preferredStreamName,
          positionSec: body.positionSec,
          isPlaying: body.isPlaying,
          playbackSpeed: body.playbackSpeed,
        });
        sendJson(res, 200, created);
        return;
      }

      if (action === 'join') {
        const joinRateKey = `wp-join:${getClientIp(req)}:${userId}`;
        const rateCheck = watchPartyJoinLimiter.check(joinRateKey);
        if (!rateCheck.allowed) {
          sendJson(
            res,
            429,
            {
              error: `Too many invalid room code attempts. Try again in ${rateCheck.retryAfterSec}s.`,
            },
            { 'Retry-After': String(rateCheck.retryAfterSec) },
          );
          return;
        }
        try {
          const joined = watchPartyHub.joinRoom({
            code: body.code,
            userId,
            displayName: identity.displayName,
            avatarColor: identity.avatarColor,
            clientViewerKey: body.viewerKey,
          });
          sendJson(res, 200, joined);
          return;
        } catch (joinErr) {
          watchPartyJoinLimiter.recordFailure(joinRateKey);
          throw joinErr;
        }
      }

      if (action === 'leave') {
        const left = watchPartyHub.leaveRoom({
          code: body.code,
          userId,
          clientViewerKey: body.viewerKey,
        });
        sendJson(res, 200, left);
        return;
      }

      // Per-user rate limit on room actions (`sync`, `control-mode`, `chat`, `reaction`)
      const opKey = `wp-op:${userId}`;
      const opCheck = watchPartyRateLimiter.check(opKey);
      if (!opCheck.allowed) {
        sendJson(
          res,
          429,
          { error: `Too many Watch Party updates. Retry in ${opCheck.retryAfterSec}s.` },
          { 'Retry-After': String(opCheck.retryAfterSec) },
        );
        return;
      }
      watchPartyRateLimiter.recordFailure(opKey);

      if (action === 'sync') {
        const snapshot = watchPartyHub.syncRoomState({
          code: body.code,
          userId,
          clientViewerKey: body.viewerKey,
          event: body.event,
          positionSec: body.positionSec,
          isPlaying: body.isPlaying,
          playbackSpeed: body.playbackSpeed,
          episode: body.episode,
          media: body.media,
          preferredProviderCategory: body.preferredProviderCategory,
          preferredStreamName: body.preferredStreamName,
          viewerStatus: body.viewerStatus,
        });
        sendJson(res, 200, { room: snapshot });
        return;
      }

      if (action === 'control-mode') {
        const snapshot = watchPartyHub.setControlMode({
          code: body.code,
          userId,
          clientViewerKey: body.viewerKey,
          controlMode: body.controlMode,
        });
        sendJson(res, 200, { room: snapshot });
        return;
      }

      if (action === 'chat') {
        const message = watchPartyHub.sendChatMessage({
          code: body.code,
          userId,
          clientViewerKey: body.viewerKey,
          text: body.text,
        });
        sendJson(res, 200, { message });
        return;
      }

      if (action === 'reaction') {
        const reaction = watchPartyHub.sendReaction({
          code: body.code,
          userId,
          clientViewerKey: body.viewerKey,
          emoji: body.emoji,
        });
        sendJson(res, 200, { reaction });
        return;
      }

      sendJson(res, 400, { error: 'Unsupported Watch Party action.' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Watch Party request failed.';
      const status = msg.startsWith('Forbidden:')
        ? 403
        : msg.includes('capacity')
          ? 503
          : msg.includes('Payload too large')
            ? 413
            : msg.includes('not found')
              ? 404
              : 400;
      sendJson(res, status, { error: msg });
    }
  });
  middlewares.use('/api/auth/register', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    try {
      const token = extractBearerToken(req);
      const callerId = await resolveUserIdWithCloudSync(token);
      if (!callerId || !activeDb().isUserAdmin(callerId)) {
        sendJson(res, 403, {
          error: 'Only an administrator can create new user accounts.',
        });
        return;
      }
      const body = await readJsonBody<{
        email?: string;
        password?: string;
        displayName?: string;
        avatarColor?: string;
        role?: 'admin' | 'user';
      }>(req);
      const createdUser = activeDb().adminCreateUser(callerId, {
        email: body.email || '',
        password: body.password || '',
        displayName: body.displayName || '',
        role: body.role,
        avatarColor: body.avatarColor,
      });
      sendJson(res, 200, { user: redactAdminUser(createdUser) });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'User creation failed',
      });
    }
  });

  middlewares.use('/api/auth/change-password', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const rateKey = `pwd:${getClientIp(req)}:${userId}`;
    const rateCheck = authLimiter.check(rateKey);
    if (!rateCheck.allowed) {
      sendJson(
        res,
        429,
        {
          error: `Too many failed password attempts. Please wait ${rateCheck.retryAfterSec}s before trying again.`,
        },
        { 'Retry-After': String(rateCheck.retryAfterSec) },
      );
      return;
    }

    try {
      const body = await readJsonBody<{
        currentPassword?: string;
        newPassword?: string;
      }>(req);
      activeDb().changeUserPassword({
        userId,
        currentPassword: body.currentPassword || '',
        newPassword: body.newPassword || '',
        retainToken: token,
      });
      authLimiter.reset(rateKey);
      sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
    } catch (err) {
      authLimiter.recordFailure(rateKey);
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'Failed to change password.',
      });
    }
  });

  middlewares.use('/api/admin/users', async (req, res) => {
    const token = extractBearerToken(req);
    const adminId = await resolveUserIdWithCloudSync(token);
    if (!adminId) {
      sendJson(res, 401, { error: 'Unauthorized: Please sign in.' });
      return;
    }
    if (!activeDb().isUserAdmin(adminId)) {
      sendJson(res, 403, {
        error: 'Forbidden: Administrator access required.',
      });
      return;
    }

    try {
      if (req.method === 'GET') {
        sendJson(res, 200, {
          users: redactAdminUsers(activeDb().adminListUsers(adminId)),
          diagnostics: activeDb().getStorageEfficiencyReport(),
        });
        return;
      }

      if (req.method === 'POST') {
        const body = await readJsonBody<{
          email?: string;
          password?: string;
          displayName?: string;
          role?: 'admin' | 'user';
          avatarColor?: string;
        }>(req);
        const created = activeDb().adminCreateUser(adminId, {
          email: body.email || '',
          password: body.password || '',
          displayName: body.displayName || '',
          role: body.role,
          avatarColor: body.avatarColor,
        });
        sendJson(res, 200, {
          user: redactAdminUser(created),
          users: redactAdminUsers(activeDb().adminListUsers(adminId)),
        });
        return;
      }

      if (req.method === 'PUT') {
        const body = await readJsonBody<{
          targetUserId?: number;
          email?: string;
          displayName?: string;
          role?: 'admin' | 'user';
          avatarColor?: string;
          newPassword?: string;
        }>(req);
        if (!body.targetUserId) {
          sendJson(res, 400, { error: 'Missing targetUserId' });
          return;
        }
        const updated = activeDb().adminUpdateUser(adminId, Number(body.targetUserId), {
          email: body.email,
          displayName: body.displayName,
          role: body.role,
          avatarColor: body.avatarColor,
          newPassword: body.newPassword,
        });
        userIdentityCache.delete(Number(body.targetUserId));
        if (body.newPassword && body.newPassword.trim()) {
          watchPartyHub.removeAllUserSessions(Number(body.targetUserId));
        }
        sendJson(res, 200, {
          user: redactAdminUser(updated),
          users: redactAdminUsers(activeDb().adminListUsers(adminId)),
        });
        return;
      }

      if (req.method === 'DELETE') {
        const urlObj = new URL(req.url || '', 'http://localhost');
        const targetId = Number(urlObj.searchParams.get('id') || 0);
        if (!targetId) {
          sendJson(res, 400, { error: 'Missing user id parameter' });
          return;
        }
        activeDb().adminDeleteUser(adminId, targetId);
        userIdentityCache.delete(targetId);
        watchPartyHub.removeAllUserSessions(targetId);
        sendJson(res, 200, {
          ok: true,
          users: redactAdminUsers(activeDb().adminListUsers(adminId)),
        });
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'Admin operation failed',
      });
    }
  });

  middlewares.use('/api/admin/user-providers', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const adminId = await resolveUserIdWithCloudSync(token);
    if (!adminId) {
      sendJson(res, 401, { error: 'Unauthorized: Please sign in.' });
      return;
    }
    if (!activeDb().isUserAdmin(adminId)) {
      sendJson(res, 403, { error: 'Forbidden: Administrator access required.' });
      return;
    }
    try {
      const body = await readJsonBody<{
        targetUserId?: number;
        providers?: DbProviderRecord[];
      }>(req);
      if (!body.targetUserId) {
        sendJson(res, 400, { error: 'Missing targetUserId' });
        return;
      }
      activeDb().syncUserProviders(
        Number(body.targetUserId),
        Array.isArray(body.providers) ? body.providers : [],
      );
      sendJson(res, 200, {
        ok: true,
        users: redactAdminUsers(activeDb().adminListUsers(adminId)),
      });
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'Failed to update user providers',
      });
    }
  });

  middlewares.use('/api/auth/login', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    let rateKey = `login:${getClientIp(req)}`;
    try {
      const body = await readJsonBody<{ email?: string; password?: string }>(req);
      const cleanEmail = (body.email || '').trim().toLowerCase();
      rateKey = `login:${getClientIp(req)}:${cleanEmail}`;

      const rateCheck = authLimiter.check(rateKey);
      if (!rateCheck.allowed) {
        sendJson(
          res,
          429,
          {
            error: `Too many failed sign-in attempts. Please wait ${rateCheck.retryAfterSec}s before trying again.`,
          },
          { 'Retry-After': String(rateCheck.retryAfterSec) },
        );
        return;
      }

      await activeDb().ensureHydratedFromTursoCloud();
      let result: ReturnType<StreamZDatabase['loginUser']>;
      try {
        result = activeDb().loginUser({
          email: cleanEmail,
          password: body.password || '',
        });
      } catch {
        await activeDb().ensureHydratedFromTursoCloud(true);
        result = activeDb().loginUser({
          email: cleanEmail,
          password: body.password || '',
        });
      }
      authLimiter.reset(rateKey);
      // Single-device enforcement: terminate any active FFmpeg streams from the user's previous device/session
      const uid = result.state.user.id;
      const existingStreams = activeUserFfmpegStreams.get(uid);
      if (existingStreams) {
        for (const proc of existingStreams) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Ignore already-dead process
          }
        }
        existingStreams.clear();
      }
      sendJson(res, 200, result, {
        'Set-Cookie': `streamz_session=${encodeURIComponent(result.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
      });
    } catch (err) {
      authLimiter.recordFailure(rateKey);
      sendJson(res, 401, {
        error: err instanceof Error ? err.message : 'Login failed',
      });
    }
  });

  middlewares.use('/api/auth/logout', async (req, res) => {
    const token = extractBearerToken(req);
    if (token) {
      await activeDb().ensureHydratedFromTursoCloud();
      const uid = activeDb().resolveUserIdFromToken(token);
      if (uid) {
        watchPartyHub.removeAllUserSessions(uid);
      }
      activeDb().revokeSession(token);
    }
    sendJson(
      res,
      200,
      { ok: true },
      {
        'Set-Cookie': 'streamz_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
      },
    );
  });

  middlewares.use('/api/user/state', async (req, res) => {
    try {
      const token = extractBearerToken(req);
      const userId = await resolveUserIdWithCloudSync(token);
      if (!userId) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      const state = activeDb().getUserState(userId);
      sendJson(res, 200, state, undefined, req);
    } catch (err) {
      sendJson(res, 404, {
        error: err instanceof Error ? err.message : 'User state not found',
      });
    }
  });

  middlewares.use('/api/user/providers', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      const body = await readJsonBody<{
        providers?: DbProviderRecord[];
        streamingConfigCompact?: string;
      }>(req);
      activeDb().syncUserProviders(
        userId,
        Array.isArray(body.providers) ? body.providers : [],
        body.streamingConfigCompact,
      );
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to sync providers',
      });
    }
  });

  middlewares.use('/api/user/watch-history', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      const body = await readJsonBody<{
        action?: 'upsert' | 'delete' | 'clear';
        entry?: DbWatchHistoryRecord;
        mediaId?: string;
      }>(req);

      if (body.action === 'upsert' && body.entry) {
        activeDb().upsertWatchHistoryItem(userId, body.entry);
      } else if (body.action === 'delete' && body.mediaId) {
        activeDb().deleteWatchHistoryItem(userId, body.mediaId);
      } else if (body.action === 'clear') {
        activeDb().clearWatchHistory(userId);
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to update watch history',
      });
    }
  });

  middlewares.use('/api/user/watchlist', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const token = extractBearerToken(req);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      const body = await readJsonBody<{ watchlist?: DbWatchlistRecord[] }>(req);
      activeDb().syncUserWatchlist(
        userId,
        Array.isArray(body.watchlist) ? body.watchlist : [],
      );
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to sync watchlist',
      });
    }
  });

  // Protected Admin-Only DB Diagnostics Endpoint
  middlewares.use('/api/db/diagnostics', async (req, res) => {
    const token = extractBearerToken(req);
    const callerId = await resolveUserIdWithCloudSync(token);
    if (!callerId) {
      sendJson(res, 401, { error: 'Unauthorized: Sign in required.' });
      return;
    }
    if (!activeDb().isUserAdmin(callerId)) {
      sendJson(res, 403, { error: 'Forbidden: Administrator access required.' });
      return;
    }
    try {
      const report = activeDb().getStorageEfficiencyReport();
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to read DB diagnostics',
      });
    }
  });

  // 1. Resolve stremio-addons.net page slugs (Requires Authenticated User)
  middlewares.use('/api/resolve-stremio-addon', async (req, res) => {
    const urlObj = new URL(req.url || '', 'http://localhost');
    const token = extractBearerToken(req, urlObj);
    const userId = await resolveUserIdWithCloudSync(token);
    if (!userId) {
      sendJson(res, 401, { error: 'Authentication required to resolve addons.' });
      return;
    }

    try {
      const slug = (urlObj.searchParams.get('slug') || '')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '');

      if (!slug) {
        sendJson(res, 400, { error: 'Missing slug parameter' });
        return;
      }

      const pageResp = await fetch(
        `https://stremio-addons.net/addons/${encodeURIComponent(slug)}`,
        {
          headers: {
            'User-Agent': 'streamZ/1.0 (Declarative Stremio Addon Resolver)',
            Accept: 'text/html',
          },
          redirect: 'manual',
        },
      );

      if (!pageResp.ok) {
        sendJson(res, pageResp.status, { error: `Upstream returned ${pageResp.status}` });
        return;
      }

      const html = await pageResp.text();
      const match = html.match(/https:\/\/[^"\\]+\/manifest\.json/i);
      if (match && match[0] && isSafePublicUrl(match[0], true)) {
        sendJson(res, 200, { manifestUrl: match[0] });
        return;
      }

      sendJson(res, 404, { error: 'No safe manifestUrl found on addon page' });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Resolver error',
      });
    }
  });

  // 1a. High-Speed Redis + L1 LRU Stremio JSON Cache Proxy (SSRF + Auth Policy Hardened)
  middlewares.use('/api/stremio-proxy', async (req, res) => {
    try {
      const urlObj = new URL(req.url || '', 'http://localhost');
      const targetUrl = (urlObj.searchParams.get('url') || '').trim();
      const token = extractBearerToken(req, urlObj);

      // Fast-path public manifests & catalogs without waiting on Turso Cloud session sync
      let policy = evaluateStremioProxyUrlPolicy(targetUrl, false);
      if (!policy.allowed && policy.statusCode === 401) {
        const userId = await resolveUserIdWithCloudSync(token);
        policy = evaluateStremioProxyUrlPolicy(targetUrl, Boolean(userId));
      }
      if (!policy.allowed) {
        sendJson(res, policy.statusCode, { error: policy.reason });
        return;
      }

      // Determine optimal TTL based on Stremio resource type
      let ttlSec = 900; // 15 min default for catalogs
      if (targetUrl.endsWith('/manifest.json')) {
        ttlSec = 3600; // 1 hour for manifests
      } else if (targetUrl.includes('/meta/')) {
        ttlSec = 1800; // 30 min for metadata
      } else if (targetUrl.includes('/stream/')) {
        ttlSec = 90; // 90s for stream links so short-lived CDN tokens (e.g. pengu psig) never expire in cache
      } else if (targetUrl.includes('/subtitles/')) {
        ttlSec = 600; // 10 min for subtitles
      }

      const forceFreshProxy =
        urlObj.searchParams.get('fresh') === '1' && targetUrl.includes('/stream/');
      let data: unknown;
      let cacheStatus: string;
      if (forceFreshProxy) {
        data = await safeUpstreamJsonFetch(targetUrl);
        globalCache.setSync(`stremio:${targetUrl}`, data, ttlSec);
        cacheStatus = 'BYPASS-FRESH';
      } else {
        const fetched = await globalCache.getOrFetch<unknown>(
          `stremio:${targetUrl}`,
          ttlSec,
          () => safeUpstreamJsonFetch(targetUrl),
        );
        data = fetched.data;
        cacheStatus = fetched.cacheStatus;
      }

      sendJson(
        res,
        200,
        data,
        {
          'X-Cache': cacheStatus,
          'Cache-Control': forceFreshProxy ? 'no-store' : `public, max-age=${ttlSec}`,
        },
        req,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upstream fetch error';
      const status = msg.startsWith('Blocked unsafe') ? 400 : 502;
      sendJson(res, status, { error: msg });
    }
  });

  // 2. Probe media stream for duration and embedded multi-language audio tracks (Requires Auth)
  middlewares.use('/api/media-probe', async (req, res) => {
    try {
      const urlObj = new URL(req.url || '', 'http://localhost');
      const token = extractBearerToken(req, urlObj);
      const userId = await resolveUserIdWithCloudSync(token);
      if (!userId) {
        sendJson(res, 401, { error: 'Authentication required to probe media streams.' });
        return;
      }

      const rawStreamUrl = (urlObj.searchParams.get('url') || '').trim();
      if (!rawStreamUrl || !isSafePublicUrl(rawStreamUrl, false)) {
        sendJson(res, 400, { error: 'Invalid or blocked stream URL' });
        return;
      }

      if (!ffmpegPath) {
        sendJson(res, 500, { error: 'ffmpeg-static binary unavailable' });
        return;
      }

      const forceFresh = urlObj.searchParams.get('fresh') === '1';
      const probeCacheKey = `probe:${rawStreamUrl}`;
      const cachedProbe = forceFresh ? undefined : globalCache.getSync<MediaProbeResult>(probeCacheKey);
      let data: MediaProbeResult;
      let cacheStatus: string;

      if (
        cachedProbe &&
        (cachedProbe.durationSec > 0 ||
          cachedProbe.audioTracks.length > 0 ||
          cachedProbe.unreachable)
      ) {
        data = cachedProbe;
        cacheStatus = 'HIT-L1';
      } else {
        const unwrapped = await unwrapMediaStreamUrlWithStatus(rawStreamUrl, 4800);
        const resolvedUrl = unwrapped.url;
        if (unwrapped.unreachable) {
          data = {
            resolvedUrl,
            durationSec: 0,
            videoCodec: 'none',
            audioTracks: [],
            unreachable: true,
            supportsByteRange: unwrapped.supportsByteRange,
          };
          cacheStatus = 'MISS-UNREACHABLE';
          globalCache.setSync(probeCacheKey, data, 300);
        } else {
          const loopbackInputUrl = await createLoopbackMediaUrl(resolvedUrl);
          data = await new Promise<MediaProbeResult>((resolve) => {
            const proc = spawn(
              ffmpegPath!,
              [
                '-hide_banner',
                '-protocol_whitelist',
                'file,http,https,tcp,tls,crypto,pipe,fd,data,hls',
                '-user_agent',
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                '-analyzeduration',
                '350000',
                '-probesize',
                '350000',
                '-i',
                loopbackInputUrl,
              ],
              { stdio: ['ignore', 'ignore', 'pipe'] },
            );

            let stderr = '';
            let resolvedEarly = false;
            const finishProbe = () => {
              if (resolvedEarly) return;
              resolvedEarly = true;
              clearTimeout(killTimer);
              const parsed = parseFfmpegProbeOutput(stderr, resolvedUrl);
              parsed.supportsByteRange = unwrapped.supportsByteRange;
              if (
                parsed.durationSec === 0 &&
                parsed.audioTracks.length === 0 &&
                /HTTP error (403|404|410|451|500|502|503)|Server returned 4\d\d|Invalid data found/i.test(
                  stderr,
                )
              ) {
                parsed.unreachable = true;
              }
              resolve(parsed);
            };

            const killTimer = setTimeout(() => {
              proc.kill('SIGKILL');
              finishProbe();
            }, 4500);

            proc.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString('utf8');
              if (stderr.includes('At least one output file must be specified')) {
                proc.kill('SIGKILL');
                finishProbe();
              }
            });

            proc.on('close', () => {
              finishProbe();
            });
          });
          cacheStatus = 'MISS';
          const isEphemeralGoogleToken = resolvedUrl
            .toLowerCase()
            .includes('googleusercontent.com');
          if (data.durationSec > 0 || data.audioTracks.length > 0) {
            globalCache.setSync(probeCacheKey, data, isEphemeralGoogleToken ? 90 : 1800);
          } else if (data.unreachable) {
            globalCache.setSync(probeCacheKey, data, isEphemeralGoogleToken ? 60 : 300);
          }
        }
      }

      sendJson(res, 200, data, { 'X-Cache': cacheStatus }, req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Probe failed';
      const status = msg.startsWith('Blocked unsafe') ? 400 : 500;
      sendJson(res, status, { error: msg });
    }
  });

  // 2b. Background Partial Server Speed & Responsiveness Benchmark (Requires Auth)
  // Tests up to 6 candidate stream servers in parallel using a tiny bounded 64 KB byte-range check (Range: bytes=0-65535).
  // Measures TTFB latency (ms), burst throughput (Mbps), HTTPS compatibility, and reachability.
  // Returns a tiny ~400-byte JSON payload so Render outbound HTTP Response bandwidth is 0 MB.
  middlewares.use('/api/media-health-batch', async (req, res) => {
    try {
      const urlObj = new URL(req.url || '', 'http://localhost');
      const token = extractBearerToken(req, urlObj);
      const userId = await resolveUserIdWithCloudSync(token);
      if (!userId) {
        sendJson(res, 401, { error: 'Authentication required to benchmark media servers.' });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }

      const body = await readJsonBody<{
        candidates?: Array<{ id?: string; url?: string; sizeBytes?: number }>;
        pingOnly?: boolean;
        fresh?: boolean;
      }>(req);

      const isPingOnly = Boolean(body?.pingOnly);
      const forceFresh = Boolean(body?.fresh);
      const maxBatchSize = isPingOnly ? 20 : 6;
      const rawCandidates = Array.isArray(body?.candidates)
        ? body.candidates.slice(0, maxBatchSize)
        : [];

      const results = await Promise.all(
        rawCandidates.map(async (item) => {
          const id = String(item?.id || '').trim();
          const rawUrl = String(item?.url || '').trim();
          const sizeBytes = Number(item?.sizeBytes || 0);

          if (!id || !rawUrl || !isSafePublicUrl(rawUrl, false)) {
            return {
              id,
              ok: false,
              unreachable: true,
              isHttps: false,
              ttfbMs: 9999,
              speedMbps: 0,
              responsivenessScore: -1000,
              statusBadge: 'Blocked',
            };
          }

          const cacheKey = `health:${rawUrl}`;
          const cached = forceFresh
            ? undefined
            : globalCache.getSync<{
                id: string;
                ok: boolean;
                unreachable: boolean;
                isHttps: boolean;
                supportsByteRange?: boolean;
                resolvedUrl: string;
                ttfbMs: number;
                speedMbps: number;
                responsivenessScore: number;
                statusBadge: string;
              }>(cacheKey);
          if (cached) {
            return { ...cached, id };
          }

          const startAt = Date.now();
          try {
            const unwrapStart = Date.now();
            const unwrapped = await unwrapMediaStreamUrlWithStatus(
              rawUrl,
              isPingOnly ? 3600 : 4800,
            );
            const unwrapMs = Math.max(8, Date.now() - unwrapStart);
            const resolvedUrl = unwrapped.url;
            const isHttps = resolvedUrl.toLowerCase().startsWith('https://');

            if (unwrapped.unreachable || !isSafePublicUrl(resolvedUrl, false)) {
              const deadRes = {
                id,
                ok: false,
                unreachable: true,
                isHttps,
                supportsByteRange: false,
                resolvedUrl,
                ttfbMs: 9999,
                speedMbps: 0,
                responsivenessScore: -500,
                statusBadge: 'Offline',
              };
              globalCache.setSync(cacheKey, deadRes, 300);
              return deadRes;
            }

            // Fast Ping-Only Mode (for annotating streams with ms ping in < 1s):
            // unwrapMediaStreamUrlWithStatus already performed a Range: bytes=0-1 check on the final CDN!
            // For non-HLS direct files in pingOnly mode, reuse the unwrap result immediately without a 2nd TCP/TLS round-trip.
            const isLikelyHls = /\.m3u8(\?|$)|\/hls\/|\/playlist\//i.test(resolvedUrl);
            if (isPingOnly && !isLikelyHls) {
              if (!unwrapped.reachedTarget) {
                const slowPingRes = {
                  id,
                  ok: false,
                  unreachable: false,
                  isHttps,
                  supportsByteRange: unwrapped.supportsByteRange,
                  resolvedUrl,
                  ttfbMs: unwrapMs,
                  speedMbps: 0,
                  responsivenessScore: -250,
                  statusBadge: 'Slow / Timeout',
                };
                globalCache.setSync(cacheKey, slowPingRes, 120);
                return slowPingRes;
              }
              const rangeOk = unwrapped.supportsByteRange !== false;
              const latencyScore = Math.round(900 - Math.min(850, unwrapMs * 0.22));
              const httpsBonus = isHttps ? 200 : -350;
              const rangePenalty = rangeOk ? 0 : -1100;
              const responsivenessScore = Math.round(latencyScore + httpsBonus + rangePenalty);
              const statusBadge = !isHttps
                ? 'HTTP Only'
                : !rangeOk
                  ? 'No Seek · 200'
                  : `${unwrapMs}ms`;
              const fastPingRes = {
                id,
                ok: isHttps && rangeOk,
                unreachable: false,
                isHttps,
                supportsByteRange: rangeOk,
                resolvedUrl,
                ttfbMs: unwrapMs,
                speedMbps: 12,
                responsivenessScore,
                statusBadge,
              };
              const isEphemeralGoogleToken = resolvedUrl
                .toLowerCase()
                .includes('googleusercontent.com');
              globalCache.setSync(
                cacheKey,
                fastPingRes,
                isEphemeralGoogleToken ? 90 : 900,
              );
              return fastPingRes;
            }

            const targetByteRange = isPingOnly ? 'bytes=0-1023' : 'bytes=0-32767';
            const minTargetBytes = isPingOnly ? 1 : 32768;
            const timeoutMs = isPingOnly ? 2200 : 4800;

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            const fetchStart = Date.now();
            const isPixelDrainCdn = resolvedUrl.toLowerCase().includes('pixeldrain.');
            const resp = await fetch(resolvedUrl, {
              method: 'GET',
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                Range: targetByteRange,
                ...(isPixelDrainCdn
                  ? {
                      'Sec-Fetch-Dest': 'video',
                      'Sec-Fetch-Mode': 'no-cors',
                      'Sec-Fetch-Site': 'cross-site',
                    }
                  : {}),
              },
              redirect: 'follow',
              signal: controller.signal,
            });

            const cdnFirstByteMs = Math.max(8, Date.now() - fetchStart);
            // True end-to-end TTFB: use cdnFirstByteMs + a capped unwrap overhead so concurrent batch contention doesn't distort CDN ping
            const ttfbMs =
              resolvedUrl !== rawUrl && unwrapMs > 25
                ? cdnFirstByteMs + Math.min(unwrapMs, 650)
                : cdnFirstByteMs;
            let statusOk = resp.status >= 200 && resp.status < 300;
            const contentType = (resp.headers.get('content-type') || '').toLowerCase();
            let bytesRead = 0;
            let firstChunkText = '';
            const bodyTransferStart = Date.now();

            if (statusOk && resp.body) {
              const reader = resp.body.getReader();
              while (bytesRead < minTargetBytes) {
                const { done, value } = await reader.read();
                if (done || !value) break;
                if (bytesRead === 0 && value.byteLength > 0) {
                  firstChunkText = Buffer.from(
                    value.subarray(0, Math.min(2048, value.byteLength)),
                  ).toString('utf8');
                }
                bytesRead += value.byteLength;
                if (bytesRead >= minTargetBytes) break;
              }
              await reader.cancel().catch(() => {});
            } else {
              await resp.body?.cancel().catch(() => {});
            }

            // Reject HTML error pages masquerading as 200/206 video responses (e.g. broken Cloudflare workers returning text/html)
            if (
              contentType.includes('text/html') ||
              /^\s*(<!doctype\s+html|<html|<\?xml|\{"error")/i.test(firstChunkText)
            ) {
              statusOk = false;
            }

            // If this is an HLS M3U8 playlist (#EXTM3U), verify its first segment URL is actually reachable in a browser
            // (and not 403/404 like VidFast / truecedar.top / broken Vidy nodes / 2-level nebula.bright67.online playlists!)
            if (
              statusOk &&
              (contentType.includes('mpegurl') || firstChunkText.trimStart().startsWith('#EXTM3U'))
            ) {
              // Segments wrapped in /direct/external/resource/ require forged Referer/X-CSRF-Token headers that browsers cannot send on redirect
              if (firstChunkText.includes('/direct/external/resource/')) {
                statusOk = false;
              } else {
                const extractFirstHlsEntryUrl = (playlistText: string, baseUrl: string): string | null => {
                  const mapMatch = playlistText.match(/#EXT-X-MAP:[^\r\n]*URI="([^"]+)"/i);
                  if (mapMatch?.[1]) {
                    try {
                      return new URL(mapMatch[1].trim(), baseUrl).toString();
                    } catch {
                      // Fall through
                    }
                  }
                  for (const rawLine of playlistText.split(/\r?\n/)) {
                    const line = rawLine.trim();
                    if (!line || line.startsWith('#')) continue;
                    try {
                      return new URL(line, baseUrl).toString();
                    } catch {
                      // Continue
                    }
                  }
                  const absMatch = playlistText.match(/https?:\/\/[^\s"',\r\n]+/);
                  return absMatch ? absMatch[0] : null;
                };

                const firstEntryUrl = extractFirstHlsEntryUrl(firstChunkText, resolvedUrl);
                if (firstEntryUrl && isSafePublicUrl(firstEntryUrl, false)) {
                  try {
                    const segTargetBytes = isPingOnly ? 1024 : 32768;
                    const segResp = await fetch(firstEntryUrl, {
                      method: 'GET',
                      headers: {
                        'User-Agent':
                          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                        Range: `bytes=0-${segTargetBytes - 1}`,
                      },
                      redirect: 'follow',
                      signal: controller.signal,
                    });
                    const segCt = (segResp.headers.get('content-type') || '').toLowerCase();
                    if (
                      segResp.status < 200 ||
                      segResp.status >= 300 ||
                      segCt.includes('text/html')
                    ) {
                      statusOk = false;
                      await segResp.body?.cancel().catch(() => {});
                    } else if (segResp.body) {
                      const segReader = segResp.body.getReader();
                      let segFirstChunkText = '';
                      let segBytesRead = 0;
                      while (bytesRead < segTargetBytes) {
                        const { done, value } = await segReader.read();
                        if (done || !value) break;
                        if (segBytesRead === 0 && value.byteLength > 0) {
                          segFirstChunkText = Buffer.from(
                            value.subarray(0, Math.min(2048, value.byteLength)),
                          ).toString('utf8');
                        }
                        segBytesRead += value.byteLength;
                        bytesRead += value.byteLength;
                      }
                      await segReader.cancel().catch(() => {});

                      // Level-2 HLS Check: If the first entry was a sub-playlist (#EXTM3U, e.g. nebula.bright67.online),
                      // verify that its first actual media segment (.mp4/.ts/.jpg) is reachable and not 404!
                      if (segFirstChunkText.trimStart().startsWith('#EXTM3U')) {
                        if (segFirstChunkText.includes('/direct/external/resource/')) {
                          statusOk = false;
                        } else {
                          const leafSegUrl = extractFirstHlsEntryUrl(
                            segFirstChunkText,
                            segResp.url || firstEntryUrl,
                          );
                          if (leafSegUrl && isSafePublicUrl(leafSegUrl, false)) {
                            const leafResp = await fetch(leafSegUrl, {
                              method: 'GET',
                              headers: {
                                'User-Agent':
                                  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                                Range: 'bytes=0-1023',
                              },
                              redirect: 'follow',
                              signal: controller.signal,
                            });
                            const leafCt = (leafResp.headers.get('content-type') || '').toLowerCase();
                            await leafResp.body?.cancel().catch(() => {});
                            if (
                              leafResp.status < 200 ||
                              leafResp.status >= 300 ||
                              leafCt.includes('text/html')
                            ) {
                              statusOk = false;
                            }
                          }
                        }
                      }
                    }
                  } catch {
                    statusOk = false;
                  }
                }
              }
            }
            clearTimeout(timeoutId);

            // Measure pure payload transfer throughput (after HTTP headers arrive) + blend with total response time
            const bodyTransferSec = Math.max(0.012, (Date.now() - bodyTransferStart) / 1000);
            const totalFetchSec = Math.max(0.025, (Date.now() - fetchStart) / 1000);
            const burstMbps =
              bytesRead > 0 ? (bytesRead * 8) / (bodyTransferSec * 1_000_000) : 0;
            const sustainedMbps =
              bytesRead > 0 ? (bytesRead * 8) / (totalFetchSec * 1_000_000) : 0;
            const speedMbps =
              bytesRead > 0
                ? Number((burstMbps * 0.65 + sustainedMbps * 0.35).toFixed(2))
                : 0;

            if (!statusOk || bytesRead === 0) {
              const failRes = {
                id,
                ok: false,
                unreachable: true,
                isHttps,
                resolvedUrl,
                ttfbMs,
                speedMbps: 0,
                responsivenessScore: -400,
                statusBadge: 'Offline',
              };
              globalCache.setSync(cacheKey, failRes, 300);
              return failRes;
            }

            // Estimate required bitrate for zero buffering (assume ~7200s 2-hour movie if sizeBytes > 0)
            const estimatedRequiredMbps =
              sizeBytes > 0
                ? Math.max(1.5, (sizeBytes * 8) / (7200 * 1_000_000))
                : 6.0;
            const headroomRatio = speedMbps / estimatedRequiredMbps;

            // Continuous latency curve (never flattens at 1700ms so a 900ms server ALWAYS beats a 2200ms or 6000ms server!)
            const latencyScore = Math.round(900 - Math.min(850, ttfbMs * 0.22));
            const throughputBonus = Math.min(480, Math.round(headroomRatio * 150 + speedMbps * 12));
            const zeroBufferAdjustment = isPingOnly
              ? 0
              : headroomRatio >= 1.15
                ? 240
                : headroomRatio < 0.45
                  ? -360
                  : headroomRatio < 0.85
                    ? -160
                    : 0;
            const isHlsPlaylist =
              isLikelyHls ||
              contentType.includes('mpegurl') ||
              firstChunkText.trimStart().startsWith('#EXTM3U');
            const supportsByteRange =
              isHlsPlaylist ||
              resp.status === 206 ||
              Boolean(resp.headers.get('content-range'));
            const httpsBonus = isHttps ? 200 : -350;
            const rangePenalty = supportsByteRange ? 0 : -1100;
            const responsivenessScore = Math.round(
              latencyScore + throughputBonus + zeroBufferAdjustment + httpsBonus + rangePenalty,
            );

            const statusBadge = !isHttps
              ? 'HTTP Only'
              : !supportsByteRange
                ? 'No Seek · 200'
                : !isPingOnly && ttfbMs <= 1100 && headroomRatio >= 1.1
                  ? `⚡ ${ttfbMs}ms`
                  : `${ttfbMs}ms`;

            const okRes = {
              id,
              ok: isHttps && supportsByteRange,
              unreachable: false,
              isHttps,
              supportsByteRange,
              resolvedUrl,
              ttfbMs,
              speedMbps,
              responsivenessScore,
              statusBadge,
            };
            const isEphemeralGoogleToken = resolvedUrl
              .toLowerCase()
              .includes('googleusercontent.com');
            globalCache.setSync(cacheKey, okRes, isEphemeralGoogleToken ? 90 : 900);
            return okRes;
          } catch {
            const elapsed = Date.now() - startAt;
            const timeoutRes = {
              id,
              ok: false,
              unreachable: false,
              isHttps: rawUrl.toLowerCase().startsWith('https://'),
              resolvedUrl: rawUrl,
              ttfbMs: elapsed,
              speedMbps: 0,
              responsivenessScore: -300,
              statusBadge: 'Slow / Timeout',
            };
            globalCache.setSync(cacheKey, timeoutRes, 300);
            return timeoutRes;
          }
        }),
      );

      sendJson(res, 200, { results }, undefined, req);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Server health check failed',
      });
    }
  });

  // 3. Live FFmpeg Low-Latency Remux & Multi-Language Audio Transcode Stream (Requires Auth & Per-User Concurrency Cap)
  middlewares.use('/api/media-stream', async (req, res) => {
    try {
      const urlObj = new URL(req.url || '', 'http://localhost');
      const token = extractBearerToken(req, urlObj);
      const userId = await resolveUserIdWithCloudSync(token);
      if (!userId) {
        sendJson(res, 401, { error: 'Authentication required to stream media.' });
        return;
      }

      const rawStreamUrl = (urlObj.searchParams.get('url') || '').trim();
      const requestedFmt = (urlObj.searchParams.get('fmt') || 'mp3').trim().toLowerCase();
      const useOpusCodec = requestedFmt === 'opus';
      const audioTrack = Math.max(
        0,
        parseInt(urlObj.searchParams.get('audioTrack') || '0', 10) || 0,
      );
      const startSec = Math.max(
        0,
        parseFloat(urlObj.searchParams.get('start') || '0') || 0,
      );

      if (!rawStreamUrl || !isSafePublicUrl(rawStreamUrl, false) || !ffmpegPath) {
        sendJson(res, 400, { error: 'Invalid or blocked stream request' });
        return;
      }

      let clientDisconnected = false;
      const markClientDisconnected = () => {
        clientDisconnected = true;
      };
      req.once('close', markClientDisconnected);
      res.once('close', markClientDisconnected);

      res.statusCode = 200;
      res.setHeader(
        'Content-Type',
        useOpusCodec ? 'audio/webm; codecs="opus"' : 'audio/mpeg',
      );
      res.setHeader('X-Stream-Mode', 'audio-only');
      res.setHeader('X-Audio-Codec', useOpusCodec ? 'opus-48k' : 'mp3-64k');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      // Restrict CORS to trusted frontend origins (localhost, Vercel, Hugging Face, Railway, Render, or configured FRONTEND_ORIGIN)
      const reqOrigin = req.headers.origin;
      const configuredOrigin = (process.env.FRONTEND_ORIGIN || '').trim();
      if (
        typeof reqOrigin === 'string' &&
        (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin) ||
          /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(reqOrigin) ||
          /^https:\/\/[a-z0-9-]+\.hf\.space$/i.test(reqOrigin) ||
          /^https:\/\/[a-z0-9-]+\.up\.railway\.app$/i.test(reqOrigin) ||
          /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(reqOrigin) ||
          reqOrigin.includes('ngrok-free.dev') ||
          (configuredOrigin && reqOrigin === configuredOrigin))
      ) {
        res.setHeader('Access-Control-Allow-Origin', reqOrigin);
        res.setHeader('Vary', 'Origin');
      }

      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      const resolvedUrl = await unwrapMediaStreamUrl(rawStreamUrl);
      if (clientDisconnected || req.destroyed || res.writableEnded) {
        return;
      }
      const loopbackInputUrl = await createLoopbackMediaUrl(resolvedUrl);
      if (clientDisconnected || req.destroyed || res.writableEnded) {
        return;
      }

      // Enforce per-user concurrent FFmpeg process limit (evict oldest process if exceeding limit)
      let userProcs = activeUserFfmpegStreams.get(userId);
      if (!userProcs) {
        userProcs = new Set<ChildProcess>();
        activeUserFfmpegStreams.set(userId, userProcs);
      }
      while (userProcs.size >= MAX_ACTIVE_STREAMS_PER_USER) {
        const oldest = userProcs.values().next().value;
        if (!oldest) break;
        userProcs.delete(oldest);
        if (!oldest.killed) {
          oldest.kill('SIGKILL');
        }
      }

      // Adaptive Probe Size:
      // - At startSec === 0, 384 KB probe is ultra-fast (~0.4s) since MKV/MP4 headers are at byte 0.
      // - When seeking (startSec > 0), allocate 1.5 MB probe buffer so FFmpeg can read Matroska Cues / MP4 moov
      //   and locate the exact target audio cluster at large forward offsets (e.g. +20m / +60m) without stalling!
      const effectiveAnalyzeDuration = startSec > 0 ? '1400000' : '400000';
      const effectiveProbeSize = startSec > 0 ? '1500000' : '384000';

      const args: string[] = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '2',
        '-protocol_whitelist',
        'file,http,https,tcp,tls,crypto,pipe,fd,data,hls',
        '-fflags',
        '+nobuffer+flush_packets+genpts+igndts+discardcorrupt',
        '-analyzeduration',
        effectiveAnalyzeDuration,
        '-probesize',
        effectiveProbeSize,
        '-user_agent',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '4',
      ];

      if (startSec > 0) {
        args.push('-ss', String(startSec));
      }

      // Strictly enforce Audio-Only (-vn) ultra-low-bandwidth output on the server:
      // - 48k VBR Opus (~0.35 MB/min = ~42 MB per 2hr movie) for modern browsers
      // - 64k MP3 (~0.48 MB/min) fallback for legacy WebKit/test clients
      // Paired with `createRealTimeBurstPacer` (128 KB instant burst + 1.22x real-time cap)
      // so Render NEVER dumps unplayed future audio megabytes into `<audio>` buffers!
      if (useOpusCodec) {
        args.push(
          '-i',
          loopbackInputUrl,
          '-vn',
          '-map',
          `0:a:${audioTrack}?`,
          '-c:a',
          'libopus',
          '-ac',
          '2',
          '-b:a',
          '48k',
          '-vbr',
          'on',
          '-application',
          'audio',
          '-af',
          'aresample=async=1:first_pts=0',
          '-flush_packets',
          '1',
          '-f',
          'webm',
          'pipe:1',
        );
      } else {
        args.push(
          '-i',
          loopbackInputUrl,
          '-vn',
          '-map',
          `0:a:${audioTrack}?`,
          '-c:a',
          'libmp3lame',
          '-ac',
          '2',
          '-b:a',
          '64k',
          '-af',
          'aresample=async=1:first_pts=0',
          '-write_xing',
          '0',
          '-flush_packets',
          '1',
          '-f',
          'mp3',
          'pipe:1',
        );
      }

      const ffmpegProc = spawn(ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      userProcs.add(ffmpegProc);
      // Drain FFmpeg stderr continuously so >64 KB warning output never deadlocks the child process
      ffmpegProc.stderr?.resume();

      // 128 KB instant burst (~20s of Opus / ~16s of MP3) -> then 1.22x real-time pacing
      const sustainedBytesPerSec = useOpusCodec ? 7400 : 9800;
      const pacer = createRealTimeBurstPacer(128 * 1024, sustainedBytesPerSec);

      const abortPipeline = () => {
        userProcs?.delete(ffmpegProc);
        try {
          ffmpegProc.stdout?.unpipe(pacer);
          pacer.unpipe(res);
        } catch {
          // ignore
        }
        if (!pacer.destroyed) {
          pacer.destroy();
        }
        if (!ffmpegProc.killed) {
          ffmpegProc.kill('SIGKILL');
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      };

      ffmpegProc.stdout?.on('error', abortPipeline);
      pacer.on('error', abortPipeline);
      res.on('error', abortPipeline);
      req.on('close', abortPipeline);
      res.on('close', abortPipeline);
      ffmpegProc.on('error', abortPipeline);
      // On normal FFmpeg exit, ONLY unregister `ffmpegProc` and let `ffmpegProc.stdout` EOF
      // drain `pacer` (`flush()`) naturally into `res` so trailing audio is never truncated!
      ffmpegProc.on('close', () => {
        userProcs?.delete(ffmpegProc);
      });

      ffmpegProc.stdout.pipe(pacer).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : 'Stream pipeline error';
        const status = msg.startsWith('Blocked unsafe') ? 400 : 500;
        sendJson(res, status, { error: msg });
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });
}

function streamzMediaEnginePlugin(): Plugin {
  return {
    name: 'streamz-media-engine',
    configureServer(server) {
      registerStreamzApiMiddlewares(server.middlewares);
    },
    configurePreviewServer(server) {
      registerStreamzApiMiddlewares(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [react(), streamzMediaEnginePlugin()],
  server: {
    port: 5173,
    strictPort: false,
    allowedHosts: true,
  },
  preview: {
    port: Number(process.env.PORT) || 4173,
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
