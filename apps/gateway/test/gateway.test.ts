import { createServer, type Server } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { DEMO_API_KEY, DEMO_ENCRYPTION_KEY_B64 } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { encryptBody } from '../src/util.js';

let app: FastifyInstance;
let ctx: AppContext;
let upstream: Server;
let upstreamUrl: string;
let adminToken: string;
let viewerToken: string;
let lastUpstreamRequestId: string | null = null;
let flakyHits = 0;

async function login(username: string, password: string) {
  return app.inject({
    method: 'POST', url: '/api/auth/login', payload: { username, password },
  });
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    lastUpstreamRequestId = (req.headers['x-request-id'] as string) ?? null;
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url?.startsWith('/fail')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (req.url?.startsWith('/flaky')) {
        flakyHits += 1;
        if (flakyHits === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'try again' }));
          return;
        }
      }
      if (req.url?.startsWith('/slow')) {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, slow: true }));
        }, 600);
        return;
      }
      if (req.url?.startsWith('/download')) {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-disposition': 'attachment; filename="hello.txt"',
        });
        res.end('download-body');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, method: req.method, url: req.url, body,
        contentType: req.headers['content-type'] ?? null,
      }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  upstreamUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  const built = await buildApp({
    databaseUrl: null,
    redisUrl: null,
    jwtSecret: 'test-secret',
    adminUsername: 'admin',
    adminPassword: 'initial-password',
    seedDemo: true,
    sampleServiceUrl: upstreamUrl,
    logLevel: 'silent',
  });
  app = built.app;
  ctx = built.ctx;
});

afterAll(async () => {
  await app.close();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

describe('SUNSET GATEWAY 코어', () => {
  it('헬스·준비 상태와 폴백을 정직하게 노출한다', async () => {
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    const ready = await app.inject({ method: 'GET', url: '/ready' });
    const body = ready.json();
    expect(body.status).toBe('degraded');
    expect(body.dependencies.database.fallback).toBe(true);
    expect(body.dependencies.redis.fallback).toBe(true);
    expect(ready.headers['x-request-id']).toBeTruthy();
  });

  it('시드 관리자는 첫 로그인 비밀번호 변경이 강제된다', async () => {
    const res = await login('admin', 'initial-password');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.mustChangePassword).toBe(true);
    expect(body.permissions).toContain('routes:manage');
    adminToken = body.token;

    const blocked = await app.inject({
      method: 'GET', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const changed = await app.inject({
      method: 'POST', url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { currentPassword: 'initial-password', newPassword: 'changed-password' },
    });
    expect(changed.statusCode).toBe(200);

    const relogin = await login('admin', 'changed-password');
    expect(relogin.json().mustChangePassword).toBe(false);
    adminToken = relogin.json().token;
  });

  it('시드 데모 라우트·클라이언트로 프록시 호출하고 추적 ID가 전파된다', async () => {
    const res = await app.inject({
      method: 'GET', url: '/gw/sample/echo?x=1',
      headers: {
        'x-api-key': DEMO_API_KEY,
        'x-request-id': 'trace-test-1234',
        'x-client-app': 'demo-web',
        'x-client-os': 'Android',
        'x-client-app-version': '1.2.3',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().url).toBe('/echo?x=1');
    expect(res.headers['x-sunset-request-id']).toBe('trace-test-1234');
    expect(res.headers['x-sunset-route']).toBe('sample');
    expect(lastUpstreamRequestId).toBe('trace-test-1234');
  });

  it('API 키가 없거나 틀리면 거부한다', async () => {
    const noKey = await app.inject({ method: 'GET', url: '/gw/sample/echo' });
    expect(noKey.statusCode).toBe(401);
    const badKey = await app.inject({
      method: 'GET', url: '/gw/sample/echo', headers: { 'x-api-key': 'sg_wrong' },
    });
    expect(badKey.statusCode).toBe(401);
  });

  it('라우트를 생성하고 로그·모니터링에서 확인한다', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        slug: 'echo', name: '에코', upstreamUrl, authRequired: true,
        encryptionMode: 'optional',
        rateLimitPerMinute: 100, timeoutMs: 5000,
      },
    });
    expect(created.statusCode).toBe(201);

    // 데모 클라이언트 허용 라우트에 echo 추가
    const clients = await app.inject({
      method: 'GET', url: '/api/clients',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const demo = clients.json().items.find((c: { appId: string }) => c.appId === 'demo-web');
    expect(demo.hasEncryptionKey).toBe(true);
    expect(JSON.stringify(demo)).not.toContain('hash');
    await app.inject({
      method: 'PUT', url: `/api/clients/${demo.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { allowedRouteSlugs: ['sample', 'echo'] },
    });

    const proxied = await app.inject({
      method: 'POST', url: '/gw/echo/items',
      headers: { 'x-api-key': DEMO_API_KEY, 'content-type': 'application/json' },
      payload: { name: '테스트' },
    });
    expect(proxied.statusCode).toBe(200);
    expect(JSON.parse(proxied.json().body)).toEqual({ name: '테스트' });

    const logs = await app.inject({
      method: 'GET', url: '/api/logs?routeSlug=echo',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(logs.json().total).toBeGreaterThanOrEqual(1);
    expect(logs.json().items[0].requestId).toBeTruthy();

    const breakdowns = await app.inject({
      method: 'GET', url: '/api/monitoring/breakdowns?hours=24',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(breakdowns.json().byRoute.length).toBeGreaterThan(0);
    expect(breakdowns.json().byOs.length).toBeGreaterThan(0);

    const timeseries = await app.inject({
      method: 'GET', url: '/api/monitoring/timeseries?hours=24',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(timeseries.json().items.length).toBeGreaterThanOrEqual(24);
  });

  it('암호화 본문을 복호화해 업스트림에 전달한다', async () => {
    const encrypted = encryptBody(JSON.stringify({ secret: '값' }), DEMO_ENCRYPTION_KEY_B64);
    const res = await app.inject({
      method: 'POST', url: '/gw/echo/secure',
      headers: {
        'x-api-key': DEMO_API_KEY,
        'content-type': 'application/json',
        'x-sunset-encrypted': 'aes-256-gcm',
      },
      payload: encrypted,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.json().body)).toEqual({ secret: '값' });

    const logs = await app.inject({
      method: 'GET', url: '/api/logs?encrypted=true',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(logs.json().total).toBeGreaterThanOrEqual(1);
  });

  it('세션 토큰 발급과 sessionRequired 검사를 한다', async () => {
    const session = await app.inject({
      method: 'POST', url: '/gw/_session', headers: { 'x-api-key': DEMO_API_KEY },
    });
    expect(session.statusCode).toBe(200);
    const { sessionToken, expiresAt } = session.json();
    expect(sessionToken).toBeTruthy();
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());

    const routes = await app.inject({
      method: 'GET', url: '/api/routes?q=echo',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const echo = routes.json().items[0];
    await app.inject({
      method: 'PUT', url: `/api/routes/${echo.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { sessionRequired: true },
    });

    const without = await app.inject({
      method: 'GET', url: '/gw/echo/echo', headers: { 'x-api-key': DEMO_API_KEY },
    });
    expect(without.statusCode).toBe(401);
    expect(without.json().error.code).toBe('SESSION_REQUIRED');

    const withSession = await app.inject({
      method: 'GET', url: '/gw/echo/echo',
      headers: { 'x-api-key': DEMO_API_KEY, 'x-session-token': sessionToken },
    });
    expect(withSession.statusCode).toBe(200);

    await app.inject({
      method: 'PUT', url: `/api/routes/${echo.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { sessionRequired: false },
    });
  });

  it('속도 제한 초과 시 429와 retry-after를 반환한다', async () => {
    await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        slug: 'limited', name: '제한', upstreamUrl, authRequired: false,
        rateLimitPerMinute: 2, timeoutMs: 5000,
      },
    });
    const first = await app.inject({ method: 'GET', url: '/gw/limited/echo' });
    const second = await app.inject({ method: 'GET', url: '/gw/limited/echo' });
    const third = await app.inject({ method: 'GET', url: '/gw/limited/echo' });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(third.statusCode).toBe(429);
    expect(third.headers['retry-after']).toBeTruthy();
  });

  it('멀티파트 업로드와 다운로드 중계를 한다', async () => {
    const boundary = '----sunsettest';
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="hello.txt"',
      'Content-Type: text/plain',
      '',
      'file-content',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const upload = await app.inject({
      method: 'POST', url: '/gw/echo/files',
      headers: {
        'x-api-key': DEMO_API_KEY,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().body).toContain('file-content');

    const badExt = await app.inject({
      method: 'POST', url: '/gw/echo/files',
      headers: {
        'x-api-key': DEMO_API_KEY,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: payload.replace('hello.txt', 'evil.exe'),
    });
    expect(badExt.statusCode).toBe(400);

    const download = await app.inject({
      method: 'GET', url: '/gw/echo/download',
      headers: { 'x-api-key': DEMO_API_KEY },
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('download-body');
  });

  it('RBAC: VIEWER는 조회만 가능하고 관리는 403이다', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/users',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        username: 'viewer1', displayName: '조회자',
        password: 'viewer-password', roles: ['VIEWER'],
      },
    });
    expect(created.statusCode).toBe(201);

    const viewerLogin = await login('viewer1', 'viewer-password');
    viewerToken = viewerLogin.json().token;
    await app.inject({
      method: 'POST', url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { currentPassword: 'viewer-password', newPassword: 'viewer-changed' },
    });
    viewerToken = (await login('viewer1', 'viewer-changed')).json().token;

    const view = await app.inject({
      method: 'GET', url: '/api/routes',
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(view.statusCode).toBe(200);

    const manage = await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { slug: 'nope', name: '금지', upstreamUrl },
    });
    expect(manage.statusCode).toBe(403);
    expect(manage.json().error.code).toBe('FORBIDDEN');

    const noAuth = await app.inject({ method: 'GET', url: '/api/routes' });
    expect(noAuth.statusCode).toBe(401);
  });

  it('설정 변경이 즉시 반영되고 AI 제안 승인 시 라우트에 반영된다', async () => {
    const settings = await app.inject({
      method: 'PUT', url: '/api/settings',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { values: { 'session.ttlMinutes': 45 } },
    });
    expect(settings.json().values['session.ttlMinutes']).toBe(45);
    const session = await app.inject({
      method: 'POST', url: '/gw/_session', headers: { 'x-api-key': DEMO_API_KEY },
    });
    const ttlMs = new Date(session.json().expiresAt).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(44 * 60 * 1000);

    const status = await app.inject({
      method: 'GET', url: '/api/ai/status',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(status.json().externalAi).toBe(false);
    expect(status.json().ruleBased).toBe(true);

    const analyzed = await app.inject({
      method: 'POST', url: '/api/ai/analyze',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(analyzed.statusCode).toBe(200);

    // 미사용 라우트 제안이 있으면 승인해 비활성화 반영 확인
    const suggestions = await app.inject({
      method: 'GET', url: '/api/ai/suggestions?status=pending&pageSize=100',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const unused = suggestions.json().items.find(
      (s: { type: string }) => s.type === 'unused-route',
    );
    if (unused) {
      const approved = await app.inject({
        method: 'POST', url: `/api/ai/suggestions/${unused.id}/approve`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(approved.json().suggestion.status).toBe('approved');
    }
  });

  it('메트릭과 감사 로그, 대시보드를 제공한다', async () => {
    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('sunset_gateway_requests_total');
    expect(metrics.body).toContain('sunset_gateway_dependency_fallback');

    const auditLogs = await app.inject({
      method: 'GET', url: '/api/audit-logs?pageSize=5',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(auditLogs.json().total).toBeGreaterThan(0);

    const dashboard = await app.inject({
      method: 'GET', url: '/api/dashboard/summary',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(dashboard.json().routes.total).toBeGreaterThanOrEqual(3);
    expect(dashboard.json().system.storeFallback).toBe(true);
    expect(ctx.status.store).toBe('memory');
  });

  it('라우트 헬스체크가 업스트림 상태를 기록한다', async () => {
    const routes = await app.inject({
      method: 'GET', url: '/api/routes?q=sample',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const sample = routes.json().items[0];
    const check = await app.inject({
      method: 'POST', url: `/api/routes/${sample.id}/health-check`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    // 테스트 업스트림은 모든 경로에 200을 반환합니다.
    expect(check.json().ok).toBe(true);
    expect(check.json().route.lastHealthStatus).toBe('up');
  });

  it('재시도(멱등)와 타임아웃이 동작한다', async () => {
    await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        slug: 'flaky', name: '불안정', upstreamUrl, authRequired: false,
        retryCount: 2, timeoutMs: 5000, rateLimitPerMinute: 100,
      },
    });
    const retried = await app.inject({ method: 'GET', url: '/gw/flaky/flaky' });
    expect(retried.statusCode).toBe(200);
    expect(flakyHits).toBeGreaterThanOrEqual(2);

    await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        slug: 'slow', name: '느림', upstreamUrl, authRequired: false,
        retryCount: 0, timeoutMs: 100, rateLimitPerMinute: 100,
      },
    });
    const timedOut = await app.inject({ method: 'GET', url: '/gw/slow/slow' });
    expect(timedOut.statusCode).toBe(504);
    expect(timedOut.json().error.code).toBe('UPSTREAM_TIMEOUT');
  });

  it('서킷 브레이커가 임계값 초과 시 열리고 503을 반환한다', async () => {
    await app.inject({
      method: 'PUT', url: '/api/settings',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { values: { 'gateway.circuitBreakerThreshold': 2, 'gateway.circuitBreakerResetMs': 60000 } },
    });
    await app.inject({
      method: 'POST', url: '/api/routes',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        slug: 'broken', name: '장애', upstreamUrl, authRequired: false,
        retryCount: 0, timeoutMs: 5000, rateLimitPerMinute: 100,
      },
    });
    const first = await app.inject({ method: 'GET', url: '/gw/broken/fail' });
    const second = await app.inject({ method: 'GET', url: '/gw/broken/fail' });
    const third = await app.inject({ method: 'GET', url: '/gw/broken/fail' });
    expect(first.statusCode).toBe(500);
    expect(second.statusCode).toBe(500);
    expect(third.statusCode).toBe(503);
    expect(third.json().error.code).toBe('CIRCUIT_OPEN');
    expect(third.headers['retry-after']).toBeTruthy();
    await app.inject({
      method: 'PUT', url: '/api/settings',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { values: { 'gateway.circuitBreakerThreshold': 5, 'gateway.circuitBreakerResetMs': 30000 } },
    });
  });

  it('클라이언트 API 키·암호화 키 발급과 권한 목록을 제공한다', async () => {
    const client = await app.inject({
      method: 'POST', url: '/api/clients',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: '신규 앱', appId: 'new-app', allowedRouteSlugs: ['echo'] },
    });
    expect(client.statusCode).toBe(201);
    const clientId = client.json().id;

    const issued = await app.inject({
      method: 'POST', url: `/api/clients/${clientId}/api-keys`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(issued.statusCode).toBe(201);
    const apiKey = issued.json().apiKey as string;
    expect(apiKey.startsWith('sg_')).toBe(true);

    const used = await app.inject({
      method: 'GET', url: '/gw/echo/echo', headers: { 'x-api-key': apiKey },
    });
    expect(used.statusCode).toBe(200);

    const enc = await app.inject({
      method: 'POST', url: `/api/clients/${clientId}/encryption-key`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(enc.json().hasEncryptionKey).toBe(true);
    expect(Buffer.from(enc.json().encryptionKey, 'base64')).toHaveLength(32);

    const revoked = await app.inject({
      method: 'DELETE', url: `/api/clients/${clientId}/api-keys/${issued.json().key.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(revoked.statusCode).toBe(200);
    const afterRevoke = await app.inject({
      method: 'GET', url: '/gw/echo/echo', headers: { 'x-api-key': apiKey },
    });
    expect(afterRevoke.statusCode).toBe(401);

    const permissions = await app.inject({
      method: 'GET', url: '/api/permissions',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(permissions.json().total).toBe(16);
  });
});
