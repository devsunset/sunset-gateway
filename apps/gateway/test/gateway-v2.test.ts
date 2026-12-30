import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { LogQueue } from '../src/cache.js';
import { DEMO_API_KEY, DEMO_ENCRYPTION_KEY_B64 } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import {
  decryptV2Frame, encryptV2Frame, v2Aad, v2ResponseAad, V2_CONTENT_TYPE,
} from '../src/crypto.js';
import { Metrics } from '../src/metrics.js';
import { MemoryKv } from '../src/store/kv.js';
import { MemoryStore } from '../src/store/store.js';
import { SharedStateSync, type CircuitState } from '../src/sync.js';
import { encryptBody } from '../src/util.js';

let app: FastifyInstance;
let ctx: AppContext;
let upstream: Server;
let upstream2: Server;
let wsUpstream: Server;
let otlpServer: Server;
let upstreamUrl: string;
let upstream2Url: string;
let wsUpstreamUrl: string;
let adminToken: string;
let demoClientId: string;
const allowedSlugs = new Set<string>(['sample']);
let hits1 = 0;
let hits2 = 0;
let countHits = 0;
let lastTraceparent: string | null = null;
let otlpPayloads: string[] = [];

const demoKey = Buffer.from(DEMO_ENCRYPTION_KEY_B64, 'base64');

function makeUpstream(onHit: () => void): Server {
  return createServer((req, res) => {
    onHit();
    lastTraceparent = (req.headers.traceparent as string) ?? null;
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url?.startsWith('/big')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: 'x'.repeat(3000) }));
        return;
      }
      if (req.url?.startsWith('/count')) {
        countHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ count: countHits }));
        return;
      }
      if (req.url?.startsWith('/sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        setTimeout(() => {
          res.write('data: second\n\n');
          res.end();
        }, 350);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, method: req.method, url: req.url, body,
        contentType: req.headers['content-type'] ?? null,
        customHeader: req.headers['x-custom'] ?? null,
        traceparent: req.headers.traceparent ?? null,
      }));
    });
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

async function createRoute(slug: string, extra: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST', url: '/api/routes',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      slug, name: slug, upstreamUrl, authRequired: true,
      rateLimitPerMinute: 10000, timeoutMs: 5000, ...extra,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  allowedSlugs.add(slug);
  await app.inject({
    method: 'PUT', url: `/api/clients/${demoClientId}`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { allowedRouteSlugs: [...allowedSlugs] },
  });
  return res.json();
}

function v2Request(slug: string, plaintext: string, key = demoKey, appId = 'demo-web', extraHeaders: Record<string, string> = {}) {
  const frame = encryptV2Frame(Buffer.from(plaintext, 'utf8'), key, v2Aad(slug, appId));
  return app.inject({
    method: 'POST', url: `/gw/${slug}/echo`,
    headers: {
      'x-api-key': DEMO_API_KEY,
      'content-type': V2_CONTENT_TYPE,
      'x-sunset-encrypted': 'v2',
      ...extraHeaders,
    },
    payload: frame,
  });
}

beforeAll(async () => {
  upstream = makeUpstream(() => { hits1 += 1; });
  upstream2 = makeUpstream(() => { hits2 += 1; });
  upstreamUrl = await listen(upstream);
  upstream2Url = await listen(upstream2);

  wsUpstream = createServer((_req, res) => { res.writeHead(404); res.end(); });
  wsUpstream.on('upgrade', (req, socket: Socket) => {
    const key = req.headers['sec-websocket-key'] as string;
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
      + `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('end', () => socket.destroy());
    socket.once('data', (frame: Buffer) => {
      const masked = (frame[1] & 0x80) !== 0;
      const length = frame[1] & 0x7f;
      const maskOffset = 2;
      const payloadOffset = masked ? maskOffset + 4 : maskOffset;
      const payload = Buffer.from(frame.subarray(payloadOffset, payloadOffset + length));
      if (masked) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= frame[maskOffset + (i % 4)];
        }
      }
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    });
  });
  wsUpstreamUrl = await listen(wsUpstream);

  otlpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      otlpPayloads.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  const otlpUrl = await listen(otlpServer);

  const built = await buildApp({
    databaseUrl: null,
    redisUrl: null,
    jwtSecret: 'test-secret',
    adminUsername: 'admin',
    adminPassword: 'initial-password',
    seedDemo: true,
    sampleServiceUrl: upstreamUrl,
    logLevel: 'silent',
    corsOrigins: ['https://console.example'],
    otlpEndpoint: otlpUrl,
  });
  app = built.app;
  ctx = built.ctx;

  const login = await app.inject({
    method: 'POST', url: '/api/auth/login',
    payload: { username: 'admin', password: 'initial-password' },
  });
  adminToken = login.json().token;
  await app.inject({
    method: 'POST', url: '/api/auth/change-password',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { currentPassword: 'initial-password', newPassword: 'changed-password' },
  });
  adminToken = (await app.inject({
    method: 'POST', url: '/api/auth/login',
    payload: { username: 'admin', password: 'changed-password' },
  })).json().token;

  const clients = await app.inject({
    method: 'GET', url: '/api/clients',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const demo = clients.json().items.find((c: { appId: string }) => c.appId === 'demo-web');
  demoClientId = demo.id;
  expect(demo.encryptionKeyVersion).toBe(1);
  expect(demo.encryptionKeyFingerprint).toHaveLength(16);
  expect(demo.encryptionKeyIssuedAt).toBeTruthy();
});

afterAll(async () => {
  app.server.closeAllConnections?.();
  await app.close();
  for (const server of [upstream, upstream2, wsUpstream, otlpServer]) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('암호화 경량화 v2', () => {
  it('모드 3종: off 기본값·암호화 거부, required 평문 거부, optional 둘 다 허용', async () => {
    const off = await createRoute('mode-off');
    expect(off.encryptionMode).toBe('off');
    expect(off.requireEncryption).toBe(false);
    const plain = await app.inject({
      method: 'POST', url: '/gw/mode-off/echo',
      headers: { 'x-api-key': DEMO_API_KEY, 'content-type': 'application/json' },
      payload: { a: 1 },
    });
    expect(plain.statusCode).toBe(200);
    const encryptedToOff = await v2Request('mode-off', '{"a":1}');
    expect(encryptedToOff.statusCode).toBe(400);
    expect(encryptedToOff.json().error.code).toBe('ENCRYPTION_NOT_ALLOWED');

    const required = await createRoute('mode-required', { encryptionMode: 'required' });
    expect(required.requireEncryption).toBe(true);
    const plainToRequired = await app.inject({
      method: 'POST', url: '/gw/mode-required/echo',
      headers: { 'x-api-key': DEMO_API_KEY, 'content-type': 'application/json' },
      payload: { a: 1 },
    });
    expect(plainToRequired.statusCode).toBe(400);
    expect(plainToRequired.json().error.code).toBe('ENCRYPTION_REQUIRED');
    const v2ToRequired = await v2Request('mode-required', '{"a":2}');
    expect(v2ToRequired.statusCode).toBe(200);
    expect(JSON.parse(v2ToRequired.json().body)).toEqual({ a: 2 });

    await createRoute('mode-optional', { encryptionMode: 'optional' });
    expect((await v2Request('mode-optional', '{"b":1}')).statusCode).toBe(200);
    const plainOptional = await app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: { 'x-api-key': DEMO_API_KEY, 'content-type': 'application/json' },
      payload: { b: 2 },
    });
    expect(plainOptional.statusCode).toBe(200);
  });

  it('구버전 requireEncryption 호환: true→required, false→optional로 정규화한다', async () => {
    const legacyRequired = await createRoute('legacy-required', { requireEncryption: true });
    expect(legacyRequired.encryptionMode).toBe('required');
    const legacyOptional = await createRoute('legacy-optional', { requireEncryption: false });
    expect(legacyOptional.encryptionMode).toBe('optional');
    expect(legacyOptional.requireEncryption).toBe(false);
  });

  it('v1 base64 봉투 호환과 encryptionVersion 로그 기록', async () => {
    const encrypted = encryptBody(JSON.stringify({ secret: '값' }), DEMO_ENCRYPTION_KEY_B64);
    const res = await app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': DEMO_API_KEY, 'content-type': 'application/json',
        'x-sunset-encrypted': 'aes-256-gcm',
      },
      payload: encrypted,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.json().body)).toEqual({ secret: '값' });

    const logs = await app.inject({
      method: 'GET', url: '/api/logs?routeSlug=mode-optional&pageSize=100',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const versions = logs.json().items.map(
      (log: { encryptionVersion?: string }) => log.encryptionVersion,
    );
    expect(versions).toContain('v1');
    expect(versions).toContain('v2');
    expect(versions).toContain('none');
  });

  it('v2 응답 암호화: 같은 키·새 nonce 프레임으로 반환한다', async () => {
    const res = await v2Request('mode-optional', '{"q":1}', demoKey, 'demo-web', {
      'x-sunset-encrypt-response': 'v2',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-sunset-encrypted']).toBe('v2');
    expect(res.headers['content-type']).toContain(V2_CONTENT_TYPE);
    const frame = res.rawPayload;
    expect(frame[0]).toBe(0x02);
    const plaintext = decryptV2Frame(
      frame, demoKey, v2ResponseAad('mode-optional', 'demo-web'),
    ).toString('utf8');
    expect(JSON.parse(plaintext).ok).toBe(true);

    // 평문 요청에는 응답 암호화를 적용하지 않습니다.
    const plain = await app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': DEMO_API_KEY, 'content-type': 'application/json',
        'x-sunset-encrypt-response': 'v2',
      },
      payload: { q: 2 },
    });
    expect(plain.headers['x-sunset-encrypted']).toBeUndefined();
    expect(plain.json().ok).toBe(true);
  });

  it('필드 암호화: 지정 필드만 복호화해 평문 값으로 치환한다', async () => {
    const enc = (value: unknown) => ({
      $enc: encryptV2Frame(
        Buffer.from(JSON.stringify(value), 'utf8'), demoKey,
        v2Aad('mode-optional', 'demo-web'),
      ).toString('base64url'),
    });
    const res = await app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': DEMO_API_KEY, 'content-type': 'application/json',
        'x-sunset-encrypted-fields': 'secret,nested.token',
      },
      payload: { name: '홍길동', secret: enc('비밀값'), nested: { token: enc(12345) } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.json().body)).toEqual({
      name: '홍길동', secret: '비밀값', nested: { token: 12345 },
    });
  });

  it('gzip 순서: compress-then-encrypt 요청과 응답 gzip', async () => {
    const gzipped = gzipSync(Buffer.from(JSON.stringify({ big: 'y'.repeat(2000) }), 'utf8'));
    const frame = encryptV2Frame(gzipped, demoKey, v2Aad('mode-optional', 'demo-web'));
    const res = await app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': DEMO_API_KEY, 'content-type': V2_CONTENT_TYPE,
        'x-sunset-encrypted': 'v2', 'x-sunset-content-encoding': 'gzip',
      },
      payload: frame,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.json().body).big).toHaveLength(2000);

    const big = await app.inject({
      method: 'GET', url: '/gw/mode-optional/big',
      headers: { 'x-api-key': DEMO_API_KEY, 'accept-encoding': 'gzip' },
    });
    expect(big.statusCode).toBe(200);
    expect(big.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(big.rawPayload).toString('utf8')).data).toHaveLength(3000);

    const small = await app.inject({
      method: 'GET', url: '/gw/mode-optional/echo',
      headers: { 'x-api-key': DEMO_API_KEY, 'accept-encoding': 'gzip' },
    });
    expect(small.headers['content-encoding']).toBeUndefined();
  });

  it('키 교체 후 옛 키 거부, 지문·버전 갱신, 키 캐시 동작', async () => {
    const clientRes = await app.inject({
      method: 'POST', url: '/api/clients',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: '회전 앱', appId: 'rotate-app', allowedRouteSlugs: ['mode-optional'] },
    });
    const clientId = clientRes.json().id;
    const apiKeyRes = await app.inject({
      method: 'POST', url: `/api/clients/${clientId}/api-keys`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const apiKey = apiKeyRes.json().apiKey as string;
    const key1Res = await app.inject({
      method: 'POST', url: `/api/clients/${clientId}/encryption-key`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const key1 = Buffer.from(key1Res.json().encryptionKey, 'base64');
    expect(key1Res.json().encryptionKeyVersion).toBe(1);

    const sendWith = (key: Buffer) => app.inject({
      method: 'POST', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': apiKey, 'content-type': V2_CONTENT_TYPE, 'x-sunset-encrypted': 'v2',
      },
      payload: encryptV2Frame(
        Buffer.from('{"n":1}', 'utf8'), key, v2Aad('mode-optional', 'rotate-app'),
      ),
    });
    expect((await sendWith(key1)).statusCode).toBe(200);
    expect((await sendWith(key1)).statusCode).toBe(200);
    expect(ctx.keyCache.hits).toBeGreaterThan(0);

    const key2Res = await app.inject({
      method: 'POST', url: `/api/clients/${clientId}/encryption-key`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const key2 = Buffer.from(key2Res.json().encryptionKey, 'base64');
    expect(key2Res.json().encryptionKeyVersion).toBe(2);
    expect(key2Res.json().encryptionKeyFingerprint)
      .not.toBe(key1Res.json().encryptionKeyFingerprint);
    expect(JSON.stringify(key2Res.json().client)).not.toContain(key2Res.json().encryptionKey);

    const oldKeyRes = await sendWith(key1);
    expect(oldKeyRes.statusCode).toBe(400);
    expect(oldKeyRes.json().error.code).toBe('DECRYPTION_FAILED');
    expect((await sendWith(key2)).statusCode).toBe(200);
  });
});

describe('고도화: 분산·캐시·스트리밍', () => {
  it('가중 라운드로빈으로 업스트림을 분산한다', async () => {
    await createRoute('lb', {
      authRequired: false,
      upstreams: [
        { url: upstreamUrl, weight: 3, enabled: true },
        { url: upstream2Url, weight: 1, enabled: true },
      ],
    });
    const before1 = hits1;
    const before2 = hits2;
    for (let i = 0; i < 8; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/gw/lb/echo' });
      expect(res.statusCode).toBe(200);
    }
    expect(hits1 - before1).toBe(6);
    expect(hits2 - before2).toBe(2);
  });

  it('헬스체크가 전체 업스트림을 검사하고 down을 분산에서 제외한다', async () => {
    const dead = createServer();
    const deadUrl = await listen(dead);
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const route = await createRoute('lb-health', {
      authRequired: false,
      upstreams: [
        { url: deadUrl, weight: 1, enabled: true },
        { url: upstream2Url, weight: 1, enabled: true },
      ],
    });
    const check = await app.inject({
      method: 'POST', url: `/api/routes/${route.id}/health-check`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(check.json().ok).toBe(true);
    expect(check.json().upstreams).toHaveLength(2);
    expect(check.json().upstreams[0].ok).toBe(false);
    expect(check.json().upstreams[1].ok).toBe(true);
    const before2 = hits2;
    for (let i = 0; i < 3; i += 1) {
      expect((await app.inject({ method: 'GET', url: '/gw/lb-health/echo' })).statusCode).toBe(200);
    }
    expect(hits2 - before2).toBe(3);
  });

  it('GET 응답 캐시 hit/miss 헤더와 본문 재사용', async () => {
    await createRoute('cached', { authRequired: false, cacheTtlSeconds: 60 });
    const first = await app.inject({ method: 'GET', url: '/gw/cached/count' });
    expect(first.headers['x-sunset-cache']).toBe('miss');
    const second = await app.inject({ method: 'GET', url: '/gw/cached/count' });
    expect(second.headers['x-sunset-cache']).toBe('hit');
    expect(second.json().count).toBe(first.json().count);
    const otherQuery = await app.inject({ method: 'GET', url: '/gw/cached/count?x=1' });
    expect(otherQuery.headers['x-sunset-cache']).toBe('miss');
  });

  it('SSE는 라우트 타임아웃으로 끊기지 않는다', async () => {
    await createRoute('sse', { authRequired: false, timeoutMs: 100 });
    const res = await app.inject({
      method: 'GET', url: '/gw/sse/sse',
      headers: { accept: 'text/event-stream' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('data: first');
    expect(res.body).toContain('data: second');
  });

  it('멀티파트 스트림 중계와 용량 제한 검사', async () => {
    const boundary = '----sunsetv2';
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="title"',
      '',
      '제목값',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="hello.txt"',
      'Content-Type: text/plain',
      '',
      'file-content-streamed',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const upload = await app.inject({
      method: 'POST', url: '/gw/mode-optional/files',
      headers: {
        'x-api-key': DEMO_API_KEY,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(upload.statusCode, upload.body).toBe(200);
    expect(upload.json().body).toContain('file-content-streamed');
    expect(upload.json().body).toContain('제목값');

    await app.inject({
      method: 'PUT', url: '/api/settings',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { values: { 'upload.maxBytes': 10 } },
    });
    try {
      const tooLarge = await app.inject({
        method: 'POST', url: '/gw/mode-optional/files',
        headers: {
          'x-api-key': DEMO_API_KEY,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload,
      });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json().error.code).toBe('UPLOAD_TOO_LARGE');
    } finally {
      await app.inject({
        method: 'PUT', url: '/api/settings',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { values: { 'upload.maxBytes': 10 * 1024 * 1024 } },
      });
    }
  });

  it('WebSocket upgrade를 업스트림으로 터널링한다', async () => {
    await createRoute('ws-echo', { upstreamUrl: wsUpstreamUrl });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);
    const key = randomBytes(16).toString('base64');
    const socket: Socket = netConnect({ host: '127.0.0.1', port });
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        const all = Buffer.concat(chunks);
        if (all.includes('\r\n\r\n') && all.length > all.indexOf('\r\n\r\n') + 4) {
          resolve(all);
        }
      });
      socket.on('error', reject);
      socket.on('connect', () => {
        socket.write(
          'GET /gw/ws-echo/echo HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
          + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
          + `x-api-key: ${DEMO_API_KEY}\r\n\r\n`,
        );
        // 핸드셰이크 응답을 받은 뒤 마스킹된 텍스트 프레임을 보냅니다.
        const onData = (chunk: Buffer) => {
          if (!chunk.includes('101')) return;
          socket.off('data', onData);
          const payload = Buffer.from('hello', 'utf8');
          const mask = randomBytes(4);
          const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
          socket.write(Buffer.concat([
            Buffer.from([0x81, 0x80 | payload.length]), mask, masked,
          ]));
        };
        socket.on('data', onData);
      });
      setTimeout(() => reject(new Error('WebSocket 응답 시간 초과')), 5000);
    });
    const text = received.toString('latin1');
    expect(text).toContain('101');
    expect(text).toContain('hello');
    socket.destroy();
  });
});

describe('고도화: 운영·보안', () => {
  it('로그 큐는 비동기 배치 기록하고 포화 시 드롭 카운터를 남긴다', async () => {
    const store = new MemoryStore();
    const metrics = new Metrics();
    const queue = new LogQueue(store, metrics, { maxQueue: 2, flushMs: 60000 });
    const makeLog = (id: string) => ({
      id, requestId: id, createdAt: new Date().toISOString(), routeId: null,
      routeSlug: 'unit', clientId: null, clientAppId: null, method: 'GET',
      path: '/gw/unit', statusCode: 200, durationMs: 1, transferType: 'general' as const,
      encrypted: false, protocol: 'http', clientApp: null, clientAppVersion: null,
      clientOs: null, clientOsVersion: null, clientDevice: null, ip: '127.0.0.1',
      userAgent: null, error: null,
    });
    queue.enqueue(makeLog('a'));
    queue.enqueue(makeLog('b'));
    queue.enqueue(makeLog('c'));
    expect(queue.dropped).toBe(1);
    expect(await store.list('requestLogs')).toHaveLength(0);
    await queue.flush();
    expect(await store.list('requestLogs')).toHaveLength(2);
    expect(metrics.counterValue('log_dropped')).toBe(1);
  });

  it('메트릭에 캐시·로그 드롭·암호화 버전 카운터가 나온다', async () => {
    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('sunset_gateway_cache_requests_total');
    expect(metrics.body).toContain('sunset_gateway_log_dropped_total');
    expect(metrics.body).toContain('sunset_gateway_encryption_requests_total{version="v2"}');
    expect(metrics.body).toContain('sunset_gateway_log_queue_depth');
  });

  it('CORS는 허용 오리진만 반사한다', async () => {
    const allowed = await app.inject({
      method: 'GET', url: '/health',
      headers: { origin: 'https://console.example' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('https://console.example');
    const denied = await app.inject({
      method: 'GET', url: '/health',
      headers: { origin: 'https://evil.example' },
    });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('라우트 커스텀 헤더 금지 목록을 강제한다', async () => {
    for (const headers of [{ authorization: 'Bearer x' }, { host: 'evil' }, { 'x-api-key': 'k' }]) {
      const res = await app.inject({
        method: 'POST', url: '/api/routes',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { slug: `bad-${Object.keys(headers)[0]}`, name: '금지', upstreamUrl, headers },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('HEADER_FORBIDDEN');
    }
    const ok = await createRoute('custom-header', {
      authRequired: false, headers: { 'x-custom': 'sunset' },
    });
    expect(ok.slug).toBe('custom-header');
    const proxied = await app.inject({ method: 'GET', url: '/gw/custom-header/echo' });
    expect(proxied.json().customHeader).toBe('sunset');
  });

  it('로그인 실패 5회면 잠긴다', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: 'POST', url: '/api/auth/login',
        payload: { username: 'lockprobe', password: 'wrong-password' },
      });
      expect(res.statusCode).toBe(401);
    }
    const locked = await app.inject({
      method: 'POST', url: '/api/auth/login',
      payload: { username: 'lockprobe', password: 'wrong-password' },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('LOGIN_LOCKED');
    expect(locked.headers['retry-after']).toBeTruthy();
  });

  it('JWT iss/aud를 검증한다', async () => {
    const me = await app.inject({
      method: 'GET', url: '/api/auth/me',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const adminId = me.json().user.id;
    const wrongAud = jwt.sign({ sub: adminId }, 'test-secret', {
      issuer: 'sunset-gateway', audience: 'other-app', expiresIn: '1h',
    });
    const rejected = await app.inject({
      method: 'GET', url: '/api/auth/me',
      headers: { authorization: `Bearer ${wrongAud}` },
    });
    expect(rejected.statusCode).toBe(401);
    const expired = jwt.sign({ sub: adminId }, 'test-secret', {
      issuer: 'sunset-gateway', audience: 'sunset-gateway-console', expiresIn: '-1s',
    });
    const expiredRes = await app.inject({
      method: 'GET', url: '/api/auth/me',
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(expiredRes.statusCode).toBe(401);
  });

  it('로그 내보내기 CSV/JSON과 관리자 내보내기/가져오기', async () => {
    const csv = await app.inject({
      method: 'GET', url: '/api/logs/export?format=csv',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\n')[0]).toContain('encryptionVersion');
    const json = await app.inject({
      method: 'GET', url: '/api/logs/export?format=json&routeSlug=mode-optional',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(json.json().total).toBeGreaterThan(0);
    const bad = await app.inject({
      method: 'GET', url: '/api/logs/export?format=xml',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(bad.statusCode).toBe(400);

    const exported = await app.inject({
      method: 'GET', url: '/api/admin/export',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(exported.statusCode).toBe(200);
    const exportedText = JSON.stringify(exported.json());
    expect(exportedText).not.toContain('encryptionKeyEncrypted');
    expect(exportedText).not.toContain('passwordHash');
    expect(exportedText).not.toContain('"hash"');
    expect(exported.json().routes.length).toBeGreaterThan(0);
    expect(exported.json().clients[0].encryptionKeyFingerprint).toBeDefined();

    const payload = exported.json();
    payload.routes = payload.routes.map((route: { slug: string; name: string }) => (
      route.slug === 'mode-off' ? { ...route, name: '가져온 이름' } : route
    ));
    payload.clients.push({
      name: '가져온 앱', appId: 'imported-app', description: '',
      enabled: true, allowedRouteSlugs: ['mode-off'], rateLimitPerMinute: 100,
    });
    const imported = await app.inject({
      method: 'POST', url: '/api/admin/import',
      headers: { authorization: `Bearer ${adminToken}` },
      payload,
    });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json().counts.routes).toBeGreaterThan(0);
    const routes = await app.inject({
      method: 'GET', url: '/api/routes?q=mode-off',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(routes.json().items[0].name).toBe('가져온 이름');
    const clients = await app.inject({
      method: 'GET', url: '/api/clients?q=imported-app',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(clients.json().items[0].apiKeys).toEqual([]);
    expect(clients.json().items[0].hasEncryptionKey).toBe(false);
  });

  it('감사 로그 해시 체인이 연결된다', async () => {
    const auditLogs = await app.inject({
      method: 'GET', url: '/api/audit-logs?pageSize=100',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const items = auditLogs.json().items as { hash?: string; prevHash?: string; action: string }[];
    expect(items.length).toBeGreaterThan(2);
    expect(items.every((item) => item.hash && item.prevHash)).toBe(true);
    const hashes = new Set(items.map((item) => item.hash));
    const linked = items.filter((item) => item.prevHash === 'GENESIS' || hashes.has(item.prevHash));
    expect(linked.length).toBe(items.length);
    expect(items.some((item) => item.action === 'admin.import')).toBe(true);
  });

  it('traceparent 전파와 OTLP 스팬 전송', async () => {
    const traceId = 'a'.repeat(32);
    const res = await app.inject({
      method: 'GET', url: '/gw/mode-optional/echo',
      headers: {
        'x-api-key': DEMO_API_KEY,
        traceparent: `00-${traceId}-${'b'.repeat(16)}-01`,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.traceparent).toContain(traceId);
    expect(lastTraceparent).toContain(traceId);
    expect(lastTraceparent).not.toContain('b'.repeat(16));
    await ctx.tracer.flush();
    const spans = otlpPayloads.join('\n');
    expect(spans).toContain(traceId);
    expect(spans).toContain('resourceSpans');
  });

  it('서킷·메트릭 kv 공유 배치 반영', async () => {
    const kv = new MemoryKv();
    const metrics = new Metrics();
    const circuits = new Map<string, CircuitState>([
      ['slug|http://up', { failures: 3, openUntil: Date.now() + 10000, halfOpenInFlight: false }],
    ]);
    const sync = new SharedStateSync(kv, metrics, circuits, true);
    sync.markCircuitDirty('slug|http://up');
    metrics.inc('cache_requests', { result: 'hit' }, 4);
    await sync.flush();
    const circuitRaw = await kv.get('circuit:slug|http://up');
    expect(JSON.parse(circuitRaw ?? '{}').failures).toBe(3);
    expect(await kv.get('metrics:cache_requests|result=hit')).toBe('4');

    // 다른 인스턴스가 연 서킷을 읽어옵니다.
    const circuits2 = new Map<string, CircuitState>();
    const sync2 = new SharedStateSync(kv, new Metrics(), circuits2, true);
    await sync2.pullCircuit('slug|http://up');
    expect(circuits2.get('slug|http://up')?.openUntil).toBeGreaterThan(Date.now());
  });

  it('사설 업스트림 차단 설정 시 DNS/사설 IP를 거부한다', async () => {
    await app.inject({
      method: 'PUT', url: '/api/settings',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { values: { 'gateway.allowPrivateUpstream': false } },
    });
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/routes',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { slug: 'private-blocked', name: '사설', upstreamUrl },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('UPSTREAM_INVALID');
    } finally {
      await app.inject({
        method: 'PUT', url: '/api/settings',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { values: { 'gateway.allowPrivateUpstream': true } },
      });
    }
  });

  it('bodyLimit과 CORS 기본값(반사 금지)', async () => {
    const built = await buildApp({
      databaseUrl: null, redisUrl: null, jwtSecret: 'test-secret',
      adminPassword: null, seedDemo: false, logLevel: 'silent',
      bodyLimitBytes: 100,
    });
    try {
      const now = new Date().toISOString();
      await built.ctx.store.put('routes', {
        id: 'route-1', slug: 'small', name: '작은 제한', description: '',
        upstreamUrl, upstreamPath: '', methods: ['POST'], authRequired: false,
        sessionRequired: false, requireEncryption: false, encryptionMode: 'off',
        rateLimitPerMinute: 10000, timeoutMs: 5000, retryCount: 0, stripPrefix: true,
        enabled: true, tags: [], headers: {}, healthPath: '/health',
        lastHealthStatus: 'unknown', lastHealthAt: null, createdAt: now, updatedAt: now,
      });
      built.ctx.snapshot.invalidate();
      const tooLarge = await built.app.inject({
        method: 'POST', url: '/gw/small/echo',
        headers: { 'content-type': 'application/json' },
        payload: { data: 'x'.repeat(200) },
      });
      expect(tooLarge.statusCode).toBe(413);
      const cors = await built.app.inject({
        method: 'GET', url: '/health',
        headers: { origin: 'https://console.example' },
      });
      expect(cors.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await built.app.close();
    }
  });
});
