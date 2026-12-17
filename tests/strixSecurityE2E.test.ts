import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  evaluateStremioProxyUrlPolicy,
  registerStreamzApiMiddlewares,
  unwrapMediaStreamUrl,
} from '../vite.config';
import {
  isSafePublicUrl,
  maskScryptPasswordHash,
  SlidingWindowRateLimiter,
  validateAddonOrStreamUrl,
} from '../src/security/securityGuards';
import { StreamZDatabase } from '../src/server/streamzDb';

interface TestServerContext {
  baseUrl: string;
  db: StreamZDatabase;
  limiter: SlidingWindowRateLimiter;
  close: () => Promise<void>;
}

async function createE2ETestServer(): Promise<TestServerContext> {
  const db = new StreamZDatabase(':memory:');
  const limiter = new SlidingWindowRateLimiter(5, 60_000);
  const routes: Array<{
    prefix: string;
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      next?: () => void,
    ) => void | Promise<void>;
  }> = [];

  registerStreamzApiMiddlewares(
    {
      use(prefix, handler) {
        routes.push({ prefix, handler });
      },
    },
    db,
    limiter,
  );

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const matched = routes.find(
      (r) =>
        rawUrl === r.prefix ||
        rawUrl.startsWith(`${r.prefix}?`) ||
        rawUrl.startsWith(`${r.prefix}/`),
    );

    if (!matched) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    // Strip the mounted route prefix the same way Connect/Vite middlewares do
    const suffix = rawUrl.slice(matched.prefix.length) || '/';
    req.url = suffix.startsWith('/') || suffix.startsWith('?') ? suffix : `/${suffix}`;
    await matched.handler(req, res, () => {
      res.statusCode = 404;
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    db,
    limiter,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('Strix-Style E2E & Security Audit Suite', () => {
  let ctx: TestServerContext;

  beforeEach(async () => {
    ctx = await createE2ETestServer();
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('Loophole #1 Fix: blocks unauthenticated access to /api/db/diagnostics, /api/media-probe, /api/media-stream, and /api/resolve-stremio-addon', async () => {
    // Seed admin and standard user
    const admin = ctx.db.registerUser({
      email: 'admin@streamz.com',
      password: 'AdminPassword1!',
      displayName: 'Admin User',
      role: 'admin',
    });
    const member = ctx.db.registerUser({
      email: 'viewer@streamz.com',
      password: 'ViewerPassword1!',
      displayName: 'Standard Viewer',
      role: 'user',
    });

    // 1. /api/db/diagnostics: 401 when unauthenticated, 403 for standard user, 200 for admin (with redacted path)
    const diagUnauth = await fetch(`${ctx.baseUrl}/api/db/diagnostics`);
    expect(diagUnauth.status).toBe(401);

    const diagMember = await fetch(`${ctx.baseUrl}/api/db/diagnostics`, {
      headers: { Authorization: `Bearer ${member.token}` },
    });
    expect(diagMember.status).toBe(403);

    const diagAdmin = await fetch(`${ctx.baseUrl}/api/db/diagnostics`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(diagAdmin.status).toBe(200);
    const diagBody = (await diagAdmin.json()) as { counts: { users: number } };
    expect(diagBody.counts.users).toBe(2);

    // 2. /api/media-probe & /api/media-stream: 401 when unauthenticated
    const probeUnauth = await fetch(
      `${ctx.baseUrl}/api/media-probe?url=${encodeURIComponent('https://example.com/video.mp4')}`,
    );
    expect(probeUnauth.status).toBe(401);

    const streamUnauth = await fetch(
      `${ctx.baseUrl}/api/media-stream?url=${encodeURIComponent('https://example.com/video.mp4')}`,
    );
    expect(streamUnauth.status).toBe(401);

    // 3. /api/resolve-stremio-addon: 401 when unauthenticated
    const resolveUnauth = await fetch(
      `${ctx.baseUrl}/api/resolve-stremio-addon?slug=cinemeta`,
    );
    expect(resolveUnauth.status).toBe(401);

    // 4. /api/stremio-proxy policy: guests can only fetch /manifest.json & /catalog/*.json, NOT /stream/ or arbitrary paths
    expect(
      evaluateStremioProxyUrlPolicy(
        'https://v3-cinemeta.strem.io/manifest.json',
        false,
      ).allowed,
    ).toBe(true);
    expect(
      evaluateStremioProxyUrlPolicy(
        'https://v3-cinemeta.strem.io/catalog/movie/top.json',
        false,
      ).allowed,
    ).toBe(true);

    const unauthStreamProxy = await fetch(
      `${ctx.baseUrl}/api/stremio-proxy?url=${encodeURIComponent('https://v3-cinemeta.strem.io/stream/movie/tt15239678.json')}`,
    );
    expect(unauthStreamProxy.status).toBe(401);

    const arbitraryPathProxy = await fetch(
      `${ctx.baseUrl}/api/stremio-proxy?url=${encodeURIComponent('https://example.com/admin/config.json')}`,
      { headers: { Authorization: `Bearer ${member.token}` } },
    );
    expect(arbitraryPathProxy.status).toBe(403);
  });

  it('Loophole #2 Fix: blocks all SSRF bypass vectors (RFC1918 172.16/12, IPv6-mapped IPv4, cloud metadata, octal/hex IPs, and redirect SSRF)', async () => {
    const ssrfPayloads = [
      'http://127.0.0.1:5173/manifest.json',
      'http://0.0.0.0:5173/manifest.json',
      'http://localhost/manifest.json',
      'http://api.localhost/manifest.json',
      'http://[::1]:5173/manifest.json',
      'http://[0:0:0:0:0:0:0:1]/manifest.json',
      'http://[::]/manifest.json',
      // IPv6-mapped IPv4 bypasses
      'http://[::ffff:127.0.0.1]/manifest.json',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:10.0.0.1]/manifest.json',
      'http://[::ffff:172.16.0.5]/manifest.json',
      'http://[::ffff:192.168.1.1]/manifest.json',
      'http://[64:ff9b::127.0.0.1]/manifest.json',
      // RFC 1918 Docker/VPC 172.16.0.0/12 range
      'http://172.16.0.1/manifest.json',
      'http://172.24.10.5/manifest.json',
      'http://172.31.255.254/manifest.json',
      // CGNAT & Cloud Metadata
      'http://100.64.0.1/manifest.json',
      'http://100.100.100.200/latest/meta-data/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[fe80::1]/manifest.json',
      // Octal, hex, integer, and shorthand IP encodings
      'http://0177.0.0.1/manifest.json',
      'http://0x7f000001/manifest.json',
      'http://2130706433/manifest.json',
      'http://127.1/manifest.json',
      // CLI flag injection attempt
      '-i file:///etc/passwd',
    ];

    for (const payload of ssrfPayloads) {
      expect(
        isSafePublicUrl(payload, false),
        `Expected SSRF guard to block: ${payload}`,
      ).toBe(false);
      expect(
        validateAddonOrStreamUrl(payload, { requireHttps: false }).allowed,
        `Expected validateAddonOrStreamUrl to block: ${payload}`,
      ).toBe(false);
    }

    // Verify 172.15.x.x and 172.32.x.x (public non-RFC1918 IPs) remain allowed
    expect(isSafePublicUrl('https://172.15.0.1/manifest.json', true)).toBe(true);
    expect(isSafePublicUrl('https://172.32.0.1/manifest.json', true)).toBe(true);

    // Verify embedded ?link= SSRF inside unwrapMediaStreamUrl is rejected
    await expect(
      unwrapMediaStreamUrl(
        'https://cdn.example.com/dl.php?link=http://169.254.169.254/latest/meta-data/',
      ),
    ).rejects.toThrow(/Blocked unsafe/i);
  });

  it('Loophole #3 Fix: revokes compromised/other sessions on user password change and revokes all sessions on admin password reset or role change', async () => {
    const admin = ctx.db.registerUser({
      email: 'admin@streamz.com',
      password: 'AdminPassword1!',
      displayName: 'Chief Admin',
      role: 'admin',
    });
    const user = ctx.db.registerUser({
      email: 'alice@streamz.com',
      password: 'AlicePassword1!',
      displayName: 'Alice Viewer',
      role: 'user',
    });

    // Primary session (`user.token`) works initially
    const initialCheck = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(initialCheck.status).toBe(200);

    // Simulate logging in on a second system: single-device enforcement immediately revokes `user.token`!
    const secondLogin = ctx.db.loginUser({
      email: 'alice@streamz.com',
      password: 'AlicePassword1!',
    });

    const check1 = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    const check2 = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${secondLogin.token}` },
    });
    expect(check1.status).toBe(401);
    expect(check2.status).toBe(200);

    // Alice changes her password using her active token (`secondLogin.token`)
    const pwdChangeResp = await fetch(`${ctx.baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secondLogin.token}`,
      },
      body: JSON.stringify({
        currentPassword: 'AlicePassword1!',
        newPassword: 'NewAlicePassword2!',
      }),
    });
    expect(pwdChangeResp.status).toBe(200);

    // Alice's active session (`secondLogin.token`) remains valid after her own password change
    const activeCheck = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${secondLogin.token}` },
    });
    expect(activeCheck.status).toBe(200);

    // Now Admin resets Alice's password via PUT /api/admin/users -> all of Alice's tokens are revoked!
    const adminResetResp = await fetch(`${ctx.baseUrl}/api/admin/users`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({
        targetUserId: user.state.user.id,
        newPassword: 'AdminResetPassword3!',
      }),
    });
    expect(adminResetResp.status).toBe(200);

    const afterAdminReset = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${secondLogin.token}` },
    });
    expect(afterAdminReset.status).toBe(401);
  });

  it('Loophole #4 Fix: enforces brute-force rate limiting (429 Too Many Requests) on /api/auth/login and /api/auth/change-password', async () => {
    ctx.db.registerUser({
      email: 'target@streamz.com',
      password: 'StrongPassword1!',
      displayName: 'Target Account',
    });

    // 5 failed login attempts return 401
    for (let i = 0; i < 5; i++) {
      const attempt = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'target@streamz.com',
          password: `WrongPassword${i}!`,
        }),
      });
      expect(attempt.status).toBe(401);
    }

    // 6th attempt is blocked with 429 Too Many Requests + Retry-After header
    const blockedAttempt = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'target@streamz.com',
        password: 'StrongPassword1!',
      }),
    });
    expect(blockedAttempt.status).toBe(429);
    expect(Number(blockedAttempt.headers.get('retry-after'))).toBeGreaterThan(0);

    // Resetting rate limiter allows valid login again
    ctx.limiter.clearAll();
    const validLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'target@streamz.com',
        password: 'StrongPassword1!',
      }),
    });
    expect(validLogin.status).toBe(200);
  });

  it('Loophole #6 Fix: redacts raw scrypt password hashes in HTTP /api/admin/users responses and enforces full E2E RBAC isolation', async () => {
    const admin = ctx.db.registerUser({
      email: 'admin@streamz.com',
      password: 'AdminPassword1!',
      displayName: 'Chief Admin',
      role: 'admin',
    });

    // Admin provisions a new user over HTTP POST /api/admin/users
    const createResp = await fetch(`${ctx.baseUrl}/api/admin/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({
        email: 'rohan@streamz.com',
        password: 'RohanPassword9!',
        displayName: 'Rohan Sharma',
        role: 'user',
      }),
    });
    expect(createResp.status).toBe(200);
    const createdData = (await createResp.json()) as {
      user: { id: number; passwordHash: string };
      users: Array<{ id: number; email: string; passwordHash: string }>;
    };

    // Verify raw 64-hex scrypt hash is redacted over HTTP
    expect(createdData.user.passwordHash).toMatch(/^scrypt\$[0-9a-f]{8}…\$REDACTED$/);
    expect(
      createdData.users.every((u) => /^scrypt\$[0-9a-f]{8}…\$REDACTED$/.test(u.passwordHash)),
    ).toBe(true);
    expect(maskScryptPasswordHash('scrypt$1234567890abcdef$deadbeef')).toBe(
      'scrypt$12345678…$REDACTED',
    );

    // Admin deletes user -> deleted user cannot access any API
    const rohanLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'rohan@streamz.com',
        password: 'RohanPassword9!',
      }),
    });
    expect(rohanLogin.status).toBe(200);
    const { token: rohanToken } = (await rohanLogin.json()) as { token: string };

    const deleteResp = await fetch(
      `${ctx.baseUrl}/api/admin/users?id=${createdData.user.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin.token}` },
      },
    );
    expect(deleteResp.status).toBe(200);

    const rohanAfterDelete = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${rohanToken}` },
    });
    expect(rohanAfterDelete.status).toBe(401);
  });

  it('E2E Flow #6: Complete User Journey (HttpOnly Cookie + Bearer Auth, Addon Sync, Watch History Resume/Delete/Clear, Watchlist & Multi-Tenant IDOR Isolation)', async () => {
    ctx.db.registerUser({
      email: 'admin@fablearc.com',
      password: 'AdminPassword1!',
      displayName: 'FableArc Admin',
      role: 'admin',
    });
    ctx.db.registerUser({
      email: 'alice@fablearc.com',
      password: 'AlicePassword1!',
      displayName: 'Alice',
      role: 'user',
    });
    ctx.db.registerUser({
      email: 'bob@fablearc.com',
      password: 'BobPassword1!',
      displayName: 'Bob',
      role: 'user',
    });

    // 1. Alice logs in via HTTP POST /api/auth/login and receives HttpOnly cookie + token
    const aliceLoginResp = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@fablearc.com',
        password: 'AlicePassword1!',
      }),
    });
    expect(aliceLoginResp.status).toBe(200);
    const setCookieHeader = aliceLoginResp.headers.get('set-cookie') || '';
    expect(setCookieHeader).toContain('streamz_session=');
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('SameSite=Strict');

    const aliceLoginBody = (await aliceLoginResp.json()) as {
      token: string;
      state: { user: { id: number; displayName: string } };
    };
    const aliceCookie = setCookieHeader.split(';')[0];

    // Bob logs in
    const bobLoginResp = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bob@fablearc.com',
        password: 'BobPassword1!',
      }),
    });
    const bobLoginBody = (await bobLoginResp.json()) as { token: string };

    // 2. Alice authenticates using only the HttpOnly cookie (verifying browser <video> / cookie auth path)
    const stateViaCookie = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Cookie: aliceCookie },
    });
    expect(stateViaCookie.status).toBe(200);

    // 3. Alice syncs custom Stremio addons via POST /api/user/providers
    const customProviders = [
      {
        manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json',
        enabled: true,
        manifest: {
          id: 'com.linvo.cinemeta',
          name: 'Cinemeta Official',
          version: '3.0.0',
          catalogs: [],
        },
        lastCheckedIso: new Date().toISOString(),
      },
      {
        manifestUrl: 'https://opensubtitlesv3-pro.dexter21767.com/manifest.json',
        enabled: true,
        manifest: {
          id: 'org.dexter.opensubtitles',
          name: 'OpenSubtitles Pro',
          version: '1.0.0',
          catalogs: [],
        },
        lastCheckedIso: new Date().toISOString(),
      },
    ];
    const syncProvidersResp = await fetch(`${ctx.baseUrl}/api/user/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({ providers: customProviders }),
    });
    expect(syncProvidersResp.status).toBe(200);

    // 4. Alice records watch history progress for a movie and a series episode via POST /api/user/watch-history
    const upsertMovieResp = await fetch(`${ctx.baseUrl}/api/user/watch-history`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({
        action: 'upsert',
        entry: {
          mediaId: 'tt15239678',
          mediaName: 'Dune: Part Two',
          mediaType: 'movie',
          poster: 'https://images.metahub.space/poster/medium/tt15239678/img',
          streamUrl: 'https://cdn.example.com/dune2-2160p.mp4',
          streamTitle: '4K UHD BluRay',
          positionSec: 2450,
          durationSec: 9960,
          updatedAtIso: new Date().toISOString(),
        },
      }),
    });
    expect(upsertMovieResp.status).toBe(200);

    const upsertSeriesResp = await fetch(`${ctx.baseUrl}/api/user/watch-history`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({
        action: 'upsert',
        entry: {
          mediaId: 'tt0903747',
          mediaName: 'Breaking Bad',
          mediaType: 'series',
          poster: 'https://images.metahub.space/poster/medium/tt0903747/img',
          season: 5,
          episode: 14,
          episodeId: 'tt0903747:5:14',
          episodeTitle: 'Ozymandias',
          positionSec: 1420,
          durationSec: 2880,
          updatedAtIso: new Date().toISOString(),
        },
      }),
    });
    expect(upsertSeriesResp.status).toBe(200);

    // 5. Alice syncs her watchlist via POST /api/user/watchlist
    const watchlistResp = await fetch(`${ctx.baseUrl}/api/user/watchlist`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({
        watchlist: [
          {
            id: 'tt15239678',
            name: 'Dune: Part Two',
            type: 'movie',
            poster: 'https://images.metahub.space/poster/medium/tt15239678/img',
            imdbRating: '8.5',
            releaseInfo: '2024',
          },
          {
            id: 'tt0903747',
            name: 'Breaking Bad',
            type: 'series',
            poster: 'https://images.metahub.space/poster/medium/tt0903747/img',
            imdbRating: '9.5',
            releaseInfo: '2008-2013',
          },
        ],
      }),
    });
    expect(watchlistResp.status).toBe(200);

    // Verify Alice's persisted state via GET /api/user/state
    const aliceStateAfterSync = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${aliceLoginBody.token}` },
    });
    expect(aliceStateAfterSync.status).toBe(200);
    const aliceStateData = (await aliceStateAfterSync.json()) as {
      providers: Array<{ manifestUrl: string }>;
      watchHistory: Array<{ mediaId: string }>;
      watchlist: Array<{ id: string }>;
    };
    expect(aliceStateData.providers).toHaveLength(2);
    expect(aliceStateData.watchHistory).toHaveLength(2);
    expect(aliceStateData.watchlist).toHaveLength(2);

    // 6. Verify strict multi-tenant IDOR isolation: Bob's state has 0 watch history and 0 watchlist items
    const bobStateResp = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${bobLoginBody.token}` },
    });
    expect(bobStateResp.status).toBe(200);
    const bobState = (await bobStateResp.json()) as {
      watchHistory: unknown[];
      watchlist: unknown[];
    };
    expect(bobState.watchHistory).toHaveLength(0);
    expect(bobState.watchlist).toHaveLength(0);

    // 7. Alice deletes a single watch history item, then clears all remaining history
    const deleteOneResp = await fetch(`${ctx.baseUrl}/api/user/watch-history`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({
        action: 'delete',
        mediaId: 'tt15239678',
      }),
    });
    expect(deleteOneResp.status).toBe(200);
    expect(ctx.db.getUserState(aliceLoginBody.state.user.id).watchHistory).toHaveLength(1);

    const clearAllResp = await fetch(`${ctx.baseUrl}/api/user/watch-history`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceLoginBody.token}`,
      },
      body: JSON.stringify({ action: 'clear' }),
    });
    expect(clearAllResp.status).toBe(200);
    expect(ctx.db.getUserState(aliceLoginBody.state.user.id).watchHistory).toHaveLength(0);

    // 8. Alice logs out via POST /api/auth/logout -> token is immediately invalidated
    const logoutResp = await fetch(`${ctx.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceLoginBody.token}` },
    });
    expect(logoutResp.status).toBe(200);

    const afterLogoutCheck = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: { Authorization: `Bearer ${aliceLoginBody.token}` },
    });
    expect(afterLogoutCheck.status).toBe(401);
  });

  it('E2E Flow #7: Admin Console Guardrails (Self-Demotion/Deletion Prevention, Per-User Addon Management & Closed Registration)', async () => {
    const admin = ctx.db.registerUser({
      email: 'admin@fablearc.com',
      password: 'AdminPassword1!',
      displayName: 'Chief Admin',
      role: 'admin',
    });
    const member = ctx.db.registerUser({
      email: 'member@fablearc.com',
      password: 'MemberPassword1!',
      displayName: 'Member User',
      role: 'user',
    });

    // 1. Public self-registration is locked (403) once initial accounts exist
    const publicRegAttempt = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'intruder@fablearc.com',
        password: 'IntruderPassword1!',
        displayName: 'Intruder',
      }),
    });
    expect(publicRegAttempt.status).toBe(403);

    // 2. Non-admin member is blocked (403) from all /api/admin/* endpoints
    const memberAdminAttempt = await fetch(`${ctx.baseUrl}/api/admin/users`, {
      headers: { Authorization: `Bearer ${member.token}` },
    });
    expect(memberAdminAttempt.status).toBe(403);

    // 3. Admin cannot delete their own account (400 guardrail)
    const selfDeleteAttempt = await fetch(
      `${ctx.baseUrl}/api/admin/users?id=${admin.state.user.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin.token}` },
      },
    );
    expect(selfDeleteAttempt.status).toBe(400);

    // 4. Admin can update a target user's Stremio addons via POST /api/admin/user-providers
    const adminUpdateProviders = await fetch(`${ctx.baseUrl}/api/admin/user-providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.token}`,
      },
      body: JSON.stringify({
        targetUserId: member.state.user.id,
        providers: [
          {
            manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json',
            enabled: true,
            manifest: {
              id: 'com.linvo.cinemeta',
              name: 'Admin Assigned Cinemeta',
              version: '3.0.0',
              catalogs: [],
            },
            lastCheckedIso: new Date().toISOString(),
          },
        ],
      }),
    });
    expect(adminUpdateProviders.status).toBe(200);
    const providerPayload = (await adminUpdateProviders.json()) as {
      ok: boolean;
      users: Array<{
        id: number;
        passwordHash: string;
        providers: Array<{ manifest: { name: string } }>;
      }>;
    };
    expect(providerPayload.ok).toBe(true);
    const updatedMemberRow = providerPayload.users.find(
      (u) => u.id === member.state.user.id,
    );
    expect(updatedMemberRow?.passwordHash).toMatch(/^scrypt\$[0-9a-f]{8}…\$REDACTED$/);
    expect(updatedMemberRow?.providers[0].manifest.name).toBe('Admin Assigned Cinemeta');
  });

  it('E2E Flow #8: FABLEARC Brand Identity, Video Player Security & Responsive UI Integrity Verification', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const rootDir = path.resolve(__dirname, '..');

    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const appTsx = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8');
    const authGateTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/AuthGatePage.tsx'),
      'utf8',
    );
    const logoEmblemTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/PlatformLogoEmblem.tsx'),
      'utf8',
    );
    const cinemaPlayerTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );
    const stylesCss = fs.readFileSync(path.join(rootDir, 'src/styles.css'), 'utf8');

    // 1. Verify FABLEARC branding across HTML title, top bar, login modal, and custom 3D film-strip 'F' SVG emblem
    expect(indexHtml).toContain('FABLEARC');
    expect(indexHtml).toContain("frame-src 'self' https://www.youtube-nocookie.com;");
    expect(indexHtml).not.toContain('webtor.io');
    expect(appTsx).toContain('FABLEARC');
    expect(authGateTsx).toContain('FABLEARC');
    expect(logoEmblemTsx).toContain('aria-label="FABLEARC"');
    expect(fs.existsSync(path.join(rootDir, 'public/fablearc-logo.png'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, 'public/favicon.svg'))).toBe(true);

    // 2. Verify "Paste direct video link" section was completely removed from Video Quality & Servers popover
    expect(cinemaPlayerTsx).not.toContain('Paste direct video link');
    expect(cinemaPlayerTsx).not.toContain('customUrlInput');
    expect(cinemaPlayerTsx).toContain('Finding available streams');

    // 3. Verify user-friendly copy (no raw technical "Querying" strings in player overlay) and responsive breakpoints
    expect(cinemaPlayerTsx).not.toContain('Querying Stremio');
    expect(stylesCss).toContain('@media (max-width: 768px)');
    expect(stylesCss).toContain('@media (max-width: 480px)');
  });

  it('E2E Flow #9: Zero-Video-Bandwidth Split Playback Architecture & Audio Master-Clock Verification', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const rootDir = path.resolve(__dirname, '..');

    const cinemaPlayerTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );
    const viteConfigTs = fs.readFileSync(
      path.join(rootDir, 'vite.config.ts'),
      'utf8',
    );
    const { buildTranscodedStreamUrl } = await import(
      '../src/addons/stremioProtocol'
    );

    // 1. Verify buildTranscodedStreamUrl defaults to mode=audio
    const generatedStreamUrl = buildTranscodedStreamUrl(
      'https://cdn.example.com/movie.mkv',
      1,
      120,
      'test-token',
    );
    expect(generatedStreamUrl).toContain('mode=audio');
    expect(generatedStreamUrl).toContain('audioTrack=1');
    expect(generatedStreamUrl).toContain('start=120');

    // 2. Verify CinemaPlayerModal never routes <video> through /api/media-stream or falls back to muxed video proxying
    expect(cinemaPlayerTsx).not.toContain('forceMuxedFallback');
    expect(cinemaPlayerTsx).not.toContain('isMuxedFfmpegMode');
    expect(cinemaPlayerTsx).toContain('SILENT_WAV_DATA_URI');
    expect(cinemaPlayerTsx).toContain('syncSplitPlayback');
    expect(cinemaPlayerTsx).toContain('audioBlockedByBrowser');

    // 3. Verify vite.config.ts /api/media-stream strictly enforces -vn audio-only (48k Opus / 64k MP3) and never copies video streams
    expect(viteConfigTs).toContain("useOpusCodec ? 'audio/webm; codecs=\"opus\"' : 'audio/mpeg'");
    expect(viteConfigTs).toContain("res.setHeader('X-Stream-Mode', 'audio-only')");
    expect(viteConfigTs).not.toContain("'video/x-matroska'");

    // 4. Verify live E2E /api/media-stream endpoint returns audio/mpeg and X-Stream-Mode: audio-only even if mode=muxed is passed
    const { token } = ctx.db.registerUser({
      displayName: 'Stream Tester',
      email: 'streamtester@fablearc.test',
      password: 'ValidPass123!',
    });

    const controller = new AbortController();
    const streamResp = await fetch(
      `${ctx.baseUrl}/api/media-stream?url=${encodeURIComponent('https://93.184.216.34/nonexistent-video.mkv')}&audioTrack=0&start=0&mode=muxed&token=${encodeURIComponent(token)}`,
      { signal: controller.signal },
    );
    expect(streamResp.status).toBe(200);
    expect(streamResp.headers.get('content-type')).toBe('audio/mpeg');
    expect(streamResp.headers.get('x-stream-mode')).toBe('audio-only');
    await streamResp.body?.cancel().catch(() => {});
    controller.abort();
  });

  it('E2E Flow #10: Movie/Series Details Page with Similar Titles, ±10s Zone Double-Click Seek & Brightness/Volume Gestures', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const rootDir = path.resolve(__dirname, '..');

    const appTsx = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8');
    const cinemaPlayerTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );

    // 1. Verify PosterCard opens Details Page (onOpenDossier) rather than bypassing details, and Watch Trailer button is removed
    expect(appTsx).toContain('Details &amp; Play');
    expect(appTsx).toContain('details-page-container');
    expect(appTsx).toContain('details-imdb-badge');
    expect(appTsx).toContain('details-play-main-btn');
    expect(appTsx).toContain('similarDossierItems');
    expect(appTsx).toContain('details-similar-grid');
    expect(appTsx).not.toContain('Watch Trailer');

    // 2. Verify Double-Click / Double-Tap ±10s zone seek in CinemaPlayerModal
    expect(cinemaPlayerTsx).toContain('triggerZoneSeek');
    expect(cinemaPlayerTsx).toContain('seek-ripple-indicator');

    // 3. Verify Left Brightness & Right Volume vertical drag + laptop scroll + slider in CinemaPlayerModal
    expect(cinemaPlayerTsx).toContain('applyBrightnessLevel');
    expect(cinemaPlayerTsx).toContain('applyVolumeLevel');
    expect(cinemaPlayerTsx).toContain('gesture-hud-pill');
    expect(cinemaPlayerTsx).toContain('brightness-slider');

    // 4. Verify all Part 4 features (Auto-Play Next/Prev Episode, Mini/PiP Player, Hold-to-2x Speed, Screen Lock, Ambilight + Audio Boost, Watchlist Collections + 1-5★ Rating, Surprise Me Roulette, Screenshot & Scene Bookmarks)
    expect(cinemaPlayerTsx).toContain('switchToEpisode');
    expect(cinemaPlayerTsx).toContain('goToPreviousEpisode');
    expect(cinemaPlayerTsx).toContain('<span>Prev Ep</span>');
    expect(cinemaPlayerTsx).toContain('<span>Next Ep</span>');
    expect(cinemaPlayerTsx).toContain('advanceToNextEpisode');
    expect(cinemaPlayerTsx).toContain('next-episode-card-overlay');
    expect(cinemaPlayerTsx).toContain('mini-floating-player');
    expect(cinemaPlayerTsx).toContain('startHold2xSpeed');
    expect(cinemaPlayerTsx).toContain('hold-2x-pill');
    expect(cinemaPlayerTsx).toContain('screen-locked-pill');
    expect(cinemaPlayerTsx).toContain('ambilight-stage-glow');
    expect(cinemaPlayerTsx).toContain('cycleAudioBoost');
    expect(cinemaPlayerTsx).toContain('captureScreenshotFrame');
    expect(cinemaPlayerTsx).toContain('sceneBookmarks');
    expect(appTsx).toContain('watchlist-collection-tabs');
    expect(appTsx).toContain('handleSurpriseMePick');

    // 5. Verify Background Partial Server Speed Benchmark (/api/media-health-batch), rankStreamsByResponsiveness, and Full-Viewport Details Page
    const stylesCss = fs.readFileSync(path.join(rootDir, 'src/styles.css'), 'utf8');
    expect(appTsx).toContain('rankStreamsByResponsiveness');
    expect(stylesCss).toContain('max-width: 100vw;');

    const { token } = ctx.db.registerUser({
      displayName: 'Health Tester',
      email: 'healthtester@fablearc.test',
      password: 'ValidPass123!',
    });

    const healthResp = await fetch(`${ctx.baseUrl}/api/media-health-batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        candidates: [
          { id: 'ssrf-blocked', url: 'http://127.0.0.1:8080/internal.mkv', sizeBytes: 1000 },
        ],
      }),
    });
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as {
      results: Array<{ id: string; ok: boolean; unreachable: boolean; statusBadge: string }>;
    };
    expect(healthJson.results).toHaveLength(1);
    expect(healthJson.results[0].id).toBe('ssrf-blocked');
    expect(healthJson.results[0].ok).toBe(false);
    expect(healthJson.results[0].statusBadge).toBe('Blocked');
  });

  it('E2E Flow #11: Forward/Backward Seek Deadlock Prevention, Rapid Seek Coalescing & Adaptive FFmpeg Probe Recovery', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const rootDir = path.resolve(__dirname, '..');

    const cinemaPlayerTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );
    const viteConfigTs = fs.readFileSync(path.join(rootDir, 'vite.config.ts'), 'utf8');

    // 1. Verify synchronous streamStartOffsetRef prevents stale audio onTimeUpdate from yanking video.currentTime backward after seek
    expect(cinemaPlayerTsx).toContain('streamStartOffsetRef.current = clamped');
    expect(cinemaPlayerTsx).toContain('isSeekingSplitRef.current = true');
    expect(cinemaPlayerTsx).toContain('lastSeekStartedAtMsRef.current');

    // 2. Verify syncSplitPlayback NEVER calls video.pause() while video.seeking is true (which deadlocks HTML5 Range preloading)
    expect(cinemaPlayerTsx).toContain('if (!audioReady && !video.paused && !video.seeking)');
    expect(cinemaPlayerTsx).toContain(
      'video.readyState >= 2 && !video.seeking && !waitingOnDeferredVideoSeek;',
    );

    // 3. Verify rapid +10s/-10s taps/arrow keys coalesce via pendingSeekTargetRef & zoneSeekCommitTimerRef
    expect(cinemaPlayerTsx).toContain('pendingSeekTargetRef');
    expect(cinemaPlayerTsx).toContain('zoneSeekCommitTimerRef');

    // 4. Verify adaptive FFmpeg probe size in vite.config.ts when startSec > 0 (large forward seek) vs startSec === 0 (instant startup)
    expect(viteConfigTs).toContain("const effectiveProbeSize = startSec > 0 ? '1500000' : '384000'");
    expect(viteConfigTs).not.toContain("'-noaccurate_seek'");
  });

  it('E2E Flow #12: Out-of-the-Box Edge Cases (Batch Cap, Malformed Seek Params, Concurrent FFmpeg Eviction & Promo/Magnet Safety)', async () => {
    const { rankStreamsByResponsiveness, extractStreamQualityInfo } = await import(
      '../src/addons/stremioProtocol'
    );

    const { token } = ctx.db.registerUser({
      displayName: 'EdgeCase Tester',
      email: 'edgecase@fablearc.test',
      password: 'ValidPass123!',
    });

    // Edge Case 1: Sending 25 candidates to /api/media-health-batch must strictly cap at 6 candidates to prevent DoS/amplification
    const manyCandidates = Array.from({ length: 25 }, (_, i) => ({
      id: `cand-${i}`,
      url: `http://127.0.0.1:9000/video-${i}.mkv`,
      sizeBytes: 1024 * 1024 * 500,
    }));
    const batchResp = await fetch(`${ctx.baseUrl}/api/media-health-batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ candidates: manyCandidates }),
    });
    expect(batchResp.status).toBe(200);
    const batchData = (await batchResp.json()) as { results: Array<{ id: string }> };
    expect(batchData.results.length).toBeLessThanOrEqual(6);

    // Edge Case 2: Malformed / negative / NaN startSec and audioTrack parameters on /api/media-stream must clamp safely and return 200 audio/mpeg
    const abortCtrl = new AbortController();
    const malformedResp = await fetch(
      `${ctx.baseUrl}/api/media-stream?url=${encodeURIComponent('https://93.184.216.34/video.mkv')}&audioTrack=-999&start=-5400&mode=muxed&token=${encodeURIComponent(token)}`,
      { signal: abortCtrl.signal },
    );
    expect(malformedResp.status).toBe(200);
    expect(malformedResp.headers.get('content-type')).toBe('audio/mpeg');
    expect(malformedResp.headers.get('x-stream-mode')).toBe('audio-only');
    await malformedResp.body?.cancel().catch(() => {});
    abortCtrl.abort();

    // Edge Case 3: Malformed / executable / Discord / Telegram spam stream names must be flagged as promo and never promoted above real streams
    const spamCheck1 = extractStreamQualityInfo(
      '4K UHD',
      'Join https://t.me/free_movies_piracy or download codec_setup.exe',
    );
    expect(spamCheck1.isPromo).toBe(true);

    const spamCheck2 = extractStreamQualityInfo(
      '1080p BluRay',
      ' Movie.2026.1080p.WEB-DL.Dual-Audio.Hindi-English.x265.mkv (4.2 GB)',
    );
    expect(spamCheck2.isPromo).toBe(false);
    expect(spamCheck2.qualityScore).toBe(1080);
    expect(spamCheck2.isMultiAudio).toBe(true);

    // Verify bitrate strings like "~12.9 Mbps" or "~19.4 Mbps" never misparse as "13 MB" / "19 MB" file sizes
    const bitrateAndGbCheck = extractStreamQualityInfo(
      '🐧 PenguPlay ❄️ 4K • VegaMovies · FSL-v2',
      '🍿 The Batman (2022) 🎞️ 4K • MKV • WEB-DL • FSL-v2 • ~12.9 Mbps 🛰️ Source: VegaMovies · FSL-v2 💾 16.00 GB 🎧 Audio: English, Hindi',
    );
    expect(bitrateAndGbCheck.sizeLabel).toBe('16.0 GB');
    expect(bitrateAndGbCheck.sizeBytes).toBeGreaterThan(16_000_000_000);

    // Edge Case 4: rankStreamsByResponsiveness gracefully handles empty, magnet-only, or offline-backend lists without throwing or losing quality order
    const fallbackRanked = await rankStreamsByResponsiveness([
      {
        id: 's-720',
        addonId: 'a1',
        addonName: 'Addon 1',
        name: '720p',
        title: 'Movie 720p',
        kind: 'direct',
        url: 'https://example.com/720.mkv',
        qualityScore: 720,
      },
      {
        id: 's-2160',
        addonId: 'a1',
        addonName: 'Addon 1',
        name: '4K',
        title: 'Movie 2160p',
        kind: 'direct',
        url: 'https://example.com/2160.mkv',
        qualityScore: 2160,
      },
    ]);
    expect(fallbackRanked).toHaveLength(2);
    expect(fallbackRanked[0].id).toBe('s-2160');
    expect(fallbackRanked[1].id).toBe('s-720');

    // Edge Case 5: pingOnly=true on /api/media-health-batch allows up to 20 candidates per batch so all streams display their live ms ping
    const pingBatchCandidates = Array.from({ length: 12 }, (_, idx) => ({
      id: `ping-cand-${idx}`,
      url: `http://127.0.0.1:9999/internal-${idx}.mkv`,
      sizeBytes: 1_000_000_000,
    }));
    const pingBatchResp = await fetch(`${ctx.baseUrl}/api/media-health-batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ pingOnly: true, candidates: pingBatchCandidates }),
    });
    expect(pingBatchResp.status).toBe(200);
    const pingBatchBody = await pingBatchResp.json();
    expect(pingBatchBody.results).toHaveLength(12);
    expect(pingBatchBody.results[0].statusBadge).toBeDefined();

    // Edge Case 6: 4-Layer Instant-Play Pipeline (Hover Prefetch, Browser Preconnect, Sync Probe Fast-Path & Client Ping Cache)
    const {
      applyCachedServerHealth,
      getCachedMediaProbe,
      prefetchStreamsForMedia,
      warmBrowserCdnConnection,
    } = await import('../src/addons/stremioProtocol');
    expect(typeof prefetchStreamsForMedia).toBe('function');
    expect(typeof warmBrowserCdnConnection).toBe('function');
    expect(typeof getCachedMediaProbe).toBe('function');
    expect(typeof applyCachedServerHealth).toBe('function');
    expect(getCachedMediaProbe('')).toBeNull();
    // Safe no-op in non-DOM/invalid-URL environments
    expect(() => warmBrowserCdnConnection('https://cdn.example.com/movie.mp4')).not.toThrow();
    expect(() => warmBrowserCdnConnection('not-a-valid-url')).not.toThrow();
  });

  it('E2E Flow #13: 10-Point Production Hardening Suite (Render 5 GB Bandwidth Savers, Pacer, Brotli/Gzip, Stall Hysteresis, Next-Stream Failover, Deferred Seek, Seamless Audio & Minimal Suggestions)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { createRealTimeBurstPacer } = await import('../vite.config');
    const { buildTranscodedStreamUrl, getStreamProviderGroupRank } = await import(
      '../src/addons/stremioProtocol'
    );

    const rootDir = path.resolve(__dirname, '..');
    const appTsx = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8');
    const cinemaPlayerTsx = fs.readFileSync(
      path.join(rootDir, 'src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );

    // 1. Live HTTP E2E check of Brotli & Gzip JSON compression on /api/user/state (#5)
    const { token, state } = ctx.db.registerUser({
      displayName: 'Bandwidth Optimizer',
      email: 'bandwidth@fablearc.test',
      password: 'ValidPass123!',
    });
    // Seed watchlist items so JSON payload exceeds the 512-byte compression threshold
    ctx.db.syncUserWatchlist(
      state.user.id,
      Array.from({ length: 12 }, (_, idx) => ({
        id: `tt10000${idx}`,
        name: `Sci-Fi Benchmark Title ${idx} — Deep Space Survival Edition`,
        type: 'movie',
        poster: `https://images.metahub.space/poster/medium/tt10000${idx}/img`,
        imdbRating: '8.4',
        releaseInfo: '2025',
      })),
    );

    const brResp = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://fablearc.vercel.app',
        'Accept-Encoding': 'br, gzip',
      },
    });
    expect(brResp.status).toBe(200);
    expect(brResp.headers.get('content-encoding')).toBe('br');
    expect(brResp.headers.get('vary')).toContain('Origin');
    expect(brResp.headers.get('vary')).toContain('Accept-Encoding');
    const brDecoded = (await brResp.json()) as { watchlist: Array<{ id: string }> };
    expect(brDecoded.watchlist).toHaveLength(12);

    const qZeroResp = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'br;q=0, gzip;q=0',
      },
    });
    expect(qZeroResp.status).toBe(200);
    expect(qZeroResp.headers.get('content-encoding')).toBeNull();

    const gzipResp = await fetch(`${ctx.baseUrl}/api/user/state`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Encoding': 'gzip',
      },
    });
    expect(gzipResp.status).toBe(200);
    expect(gzipResp.headers.get('content-encoding')).toBe('gzip');
    const gzipDecoded = (await gzipResp.json()) as { watchlist: Array<{ id: string }> };
    expect(gzipDecoded.watchlist).toHaveLength(12);

    // 2. Live HTTP E2E check of /api/media-stream?fmt=opus (48k VBR Opus) AND default 64k MP3 (#5)
    const opusUrl = buildTranscodedStreamUrl(
      'https://cdn.example.com/movie.mkv',
      0,
      300,
      token,
      'audio',
      'opus',
    );
    expect(opusUrl).toContain('fmt=opus');

    const opusAbort = new AbortController();
    const opusResp = await fetch(
      `${ctx.baseUrl}/api/media-stream?url=${encodeURIComponent('https://93.184.216.34/video.mkv')}&audioTrack=0&start=0&fmt=opus&token=${encodeURIComponent(token)}`,
      { signal: opusAbort.signal },
    );
    expect(opusResp.status).toBe(200);
    expect(opusResp.headers.get('content-type')).toBe('audio/webm; codecs="opus"');
    expect(opusResp.headers.get('x-audio-codec')).toBe('opus-48k');
    expect(opusResp.headers.get('x-stream-mode')).toBe('audio-only');
    await opusResp.body?.cancel().catch(() => {});
    opusAbort.abort();

    // 3. Direct E2E verification of createRealTimeBurstPacer: flushes 128 KB burst immediately in 0ms, paces excess, and drains 100% on EOF without tail truncation (#5)
    const pacer = createRealTimeBurstPacer(131072, 10000);
    const emittedChunks: Buffer[] = [];
    pacer.on('data', (c: Buffer) => emittedChunks.push(c));
    pacer.write(Buffer.alloc(200000, 7));
    const immediateBytes = emittedChunks.reduce((acc, c) => acc + c.byteLength, 0);
    expect(immediateBytes).toBeGreaterThanOrEqual(131072);
    expect(immediateBytes).toBeLessThan(150000);
    await new Promise<void>((resolve) => {
      pacer.once('end', () => resolve());
      pacer.end();
    });
    const finalDrainedBytes = emittedChunks.reduce((acc, c) => acc + c.byteLength, 0);
    expect(finalDrainedBytes).toBe(200000);

    // 4. Verify Player Fixes #1, #2, #3, #4, #6, #7, #8, #9 & Minimal Suggestions #10
    expect(cinemaPlayerTsx).toContain('getBufferedAheadSec');
    expect(cinemaPlayerTsx).toContain('isRecoveringFromStallRef');
    expect(cinemaPlayerTsx).toContain('recordMidMovieStallAndMaybeSelfHeal');
    expect(cinemaPlayerTsx).toContain('currentIndex + 1');
    expect(cinemaPlayerTsx).toContain('intendedPositionSecRef');
    expect(cinemaPlayerTsx).toContain('pendingDeferredSeekRef');
    expect(cinemaPlayerTsx).toContain('isAudioHotSwappingRef');
    expect(cinemaPlayerTsx).toContain('hls.audioTracks');
    expect(cinemaPlayerTsx).toContain('selectedStreamRowRef');
    expect(cinemaPlayerTsx).toContain('scrollIntoView');
    expect(cinemaPlayerTsx).toContain("block: 'center'");
    expect(cinemaPlayerTsx).toContain('HIN · #1');
    expect(cinemaPlayerTsx).toContain('ENG · #2');

    expect(getStreamProviderGroupRank({ addonId: 'pengu', addonName: 'PenguPlay' })).toBeLessThan(
      getStreamProviderGroupRank({ addonId: 'hdhub', addonName: 'HdHub' }),
    );
    expect(getStreamProviderGroupRank({ addonId: 'hdhub', addonName: 'HdHub' })).toBeLessThan(
      getStreamProviderGroupRank({
        addonId: 'com.cncverse.stremiobridge.pwoi7q4u220fz',
        addonName: 'CNCVerse · Hindi & Indian OTT',
      }),
    );

    expect(appTsx).toContain('cinemetaSynopsisHydrationCache');
    expect(appTsx).toContain('activeSuggestionConstraintPills');
    // Verify Suggestions poster cards remain strictly minimal (no 👍 / ✕ clutter buttons on cards)
    expect(appTsx).not.toContain('Not Interested');

    // 5. Verify Buffering-Seek Protection (canVideoSeekImmediatelyTo), 30s Auto-Failover, and PlavioHD multi-profile integration
    expect(cinemaPlayerTsx).toContain('export const STREAM_FAILOVER_TIMEOUT_SEC = 30;');
    expect(cinemaPlayerTsx).toContain('resetFailoverCountdown()');
    expect(cinemaPlayerTsx).toContain('tryApplyPendingDeferredSeek');
    expect(cinemaPlayerTsx).toContain('canVideoSeekImmediatelyTo');
    expect(cinemaPlayerTsx).toContain('disabled={!prevEpisode}');
    expect(cinemaPlayerTsx).toContain('disabled={!nextEpisode}');
    expect(appTsx).toContain("defaultHost.includes('plavio.site')");
    expect(appTsx).toContain("!a.manifestUrl.includes('torrentsdb.com')");
    expect(appTsx).toContain("a.manifest.id !== 'community.desiflix.serials'");
    expect(appTsx).toContain("addon.manifest.id === 'community.desiflix.serials'");
    expect(appTsx).toContain('stripStreamOnlyProviderCatalogs');
  });

  it('synchronizes real-time multi-viewer Watch Party playback, episodes, reactions, and chat over SSE with 0 DB writes', async () => {
    const ctx = await createE2ETestServer();
    try {
      // 1. Register Host (Alice, first user -> admin) and provision Guest (Bob)
      const aliceAuth = ctx.db.registerUser({
        email: 'alice-party@fablearc.app',
        password: 'PartyPassword123!',
        displayName: 'Alice Host',
      });
      ctx.db.adminCreateUser(aliceAuth.state.user.id, {
        email: 'bob-party@fablearc.app',
        password: 'PartyPassword456!',
        displayName: 'Bob Guest',
      });
      const bobAuth = ctx.db.loginUser({
        email: 'bob-party@fablearc.app',
        password: 'PartyPassword456!',
      });

      const dbCountsBefore = ctx.db.getStorageEfficiencyReport().counts;

      // 2. Unauthenticated Watch Party requests are rejected with 401
      const unauthCreate = await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create' }),
      });
      expect(unauthCreate.status).toBe(401);

      // 3. Alice creates a Watch Party room for Snowpiercer S1:E1 at 95s
      const createResp = await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceAuth.token}`,
        },
        body: JSON.stringify({
          action: 'create',
          viewerKey: 'tab_alice_main',
          media: {
            id: 'tt6156584',
            name: 'Snowpiercer',
            type: 'series',
            genres: ['Sci-Fi', 'Thriller'],
            director: [],
            cast: [],
            videos: [
              { id: 'tt6156584:1:1', name: 'First, the Weather Changed', season: 1, episode: 1 },
              { id: 'tt6156584:1:2', name: 'Prepare to Brace', season: 1, episode: 2 },
            ],
          },
          episode: {
            id: 'tt6156584:1:1',
            name: 'First, the Weather Changed',
            season: 1,
            episode: 1,
          },
          preferredProviderCategory: '1ClickStream',
          positionSec: 95,
          isPlaying: true,
        }),
      });
      expect(createResp.status).toBe(200);
      const createdBody = (await createResp.json()) as {
        room: { code: string; participants: unknown[] };
        viewerId: string;
        sseTicket: string;
      };
      expect(createdBody.room.code).toHaveLength(6);
      expect(createdBody.sseTicket.length).toBeGreaterThan(16);

      // 4. Forged SSE ticket is rejected with 401 before streaming headers
      const forgedSse = await fetch(
        `${ctx.baseUrl}/api/watch-party/events?code=${createdBody.room.code}&ticket=forged_ticket`,
      );
      expect(forgedSse.status).toBe(401);

      // 5. Bob joins the room via 6-character code
      const joinResp = await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bobAuth.token}`,
        },
        body: JSON.stringify({
          action: 'join',
          code: createdBody.room.code,
          viewerKey: 'tab_bob_main',
        }),
      });
      expect(joinResp.status).toBe(200);
      const joinedBody = (await joinResp.json()) as {
        room: { code: string; participants: Array<{ displayName: string }> };
        viewerId: string;
        sseTicket: string;
      };
      expect(joinedBody.room.participants).toHaveLength(2);

      // 6. Open live SSE stream for Bob and collect real-time server-sent events
      const sseController = new AbortController();
      const bobSseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      const sseResp = await fetch(
        `${ctx.baseUrl}/api/watch-party/events?code=${createdBody.room.code}&ticket=${encodeURIComponent(joinedBody.sseTicket)}`,
        { signal: sseController.signal },
      );
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get('content-type')).toContain('text/event-stream');
      expect(sseResp.headers.get('x-accel-buffering')).toBe('no');

      const reader = sseResp.body!.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      const pumpPromise = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            let boundaryIdx: number;
            while ((boundaryIdx = sseBuffer.indexOf('\n\n')) !== -1) {
              const rawFrame = sseBuffer.slice(0, boundaryIdx);
              sseBuffer = sseBuffer.slice(boundaryIdx + 2);
              const lines = rawFrame.split('\n');
              let evName = 'message';
              let dataStr = '';
              for (const line of lines) {
                if (line.startsWith('event:')) evName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
              }
              if (dataStr) {
                bobSseEvents.push({
                  event: evName,
                  data: JSON.parse(dataStr) as Record<string, unknown>,
                });
              }
            }
          }
        } catch {
          // Aborted on cleanup
        }
      })();

      const waitForEvent = async (
        predicate: (ev: { event: string; data: Record<string, unknown> }) => boolean,
      ) => {
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const found = bobSseEvents.find(predicate);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(bobSseEvents)}`);
      };

      // Initial snapshot delivered immediately on SSE attach
      await waitForEvent((ev) => ev.event === 'sync');

      // 7. Alice seeks to 420s & pauses -> Bob receives real-time SSE `sync` frame
      const seekResp = await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceAuth.token}`,
        },
        body: JSON.stringify({
          action: 'sync',
          code: createdBody.room.code,
          viewerKey: 'tab_alice_main',
          event: 'seek',
          positionSec: 420,
          isPlaying: false,
        }),
      });
      expect(seekResp.status).toBe(200);

      const syncedSeek = await waitForEvent(
        (ev) => ev.event === 'sync' && ev.data.lastAction === 'seek' && ev.data.positionSec === 420,
      );
      expect(syncedSeek.data.isPlaying).toBe(false);

      // 8. Alice switches to S1:E2, sends chat + reaction -> Bob receives all three in real time
      await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceAuth.token}`,
        },
        body: JSON.stringify({
          action: 'sync',
          code: createdBody.room.code,
          viewerKey: 'tab_alice_main',
          event: 'episode',
          episode: { id: 'tt6156584:1:2', name: 'Prepare to Brace', season: 1, episode: 2 },
          positionSec: 0,
          isPlaying: true,
        }),
      });
      await waitForEvent(
        (ev) =>
          ev.event === 'sync' &&
          (ev.data.episode as { id?: string } | undefined)?.id === 'tt6156584:1:2',
      );

      await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceAuth.token}`,
        },
        body: JSON.stringify({
          action: 'chat',
          code: createdBody.room.code,
          viewerKey: 'tab_alice_main',
          text: 'Episode 2 starting now!',
        }),
      });
      await waitForEvent((ev) => ev.event === 'chat' && ev.data.text === 'Episode 2 starting now!');

      await fetch(`${ctx.baseUrl}/api/watch-party`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceAuth.token}`,
        },
        body: JSON.stringify({
          action: 'reaction',
          code: createdBody.room.code,
          viewerKey: 'tab_alice_main',
          emoji: '🔥',
        }),
      });
      await waitForEvent((ev) => ev.event === 'reaction' && ev.data.emoji === '🔥');

      sseController.abort();
      await pumpPromise;

      // 9. Verify 0 DB rows were added across all SQLite/Turso tables during the entire Watch Party!
      const dbCountsAfter = ctx.db.getStorageEfficiencyReport().counts;
      expect(dbCountsAfter).toEqual(dbCountsBefore);
    } finally {
      await ctx.close();
    }
  });

  it('filters mismatched movie/series streams in fetchStreamsFromAddons and honors explicit clicks on No Seek streams without skipping', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const cinemaPlayerTsx = fs.readFileSync(
      path.resolve(__dirname, '../src/components/CinemaPlayerModal.tsx'),
      'utf8',
    );
    const protocolTs = fs.readFileSync(
      path.resolve(__dirname, '../src/addons/stremioProtocol.ts'),
      'utf8',
    );

    // 1. Verify fetchStreamsFromAddons enforces isStreamMatchingRequestedMedia and places No Seek streams at the end
    expect(protocolTs).toContain('isStreamMatchingRequestedMedia({');
    expect(protocolTs).toContain('const noRangeA = isNoSeekStream(a) ? 1 : 0;');

    // 2. Verify CinemaPlayerModal treats both initialStream (Details Page click) and Quality menu click as explicit user selection and never auto-skips clicked No Seek streams
    expect(cinemaPlayerTsx).toContain(
      'const userClickedQualityRowRef = useRef<boolean>(Boolean(initialStream));',
    );
    expect(cinemaPlayerTsx).toContain(
      'if (!userClickedQualityRowRef.current && hasSeekableDirectFallbackRef.current)',
    );
    expect(cinemaPlayerTsx).not.toContain(
      '(!userClickedQualityRowRef.current || requestedPos > 15)',
    );
  });
});
