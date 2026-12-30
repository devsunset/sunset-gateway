import { Transform, type Readable } from 'node:stream';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { loadConfig, type GatewayConfig } from './config.js';
import { createContext, type AppContext, type DependencyStatus } from './context.js';
import { ApiError } from './errors.js';
import { registerProxy } from './proxy/proxy.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerResourceRoutes } from './routes/resources.js';
import { seed } from './seed.js';
import { SettingsService } from './settings.js';
import { MemoryKv, RedisKv, type KvStore } from './store/kv.js';
import { PostgresStore } from './store/postgres.js';
import { MemoryStore, type Store } from './store/store.js';
import { resolveRequestId } from './util.js';

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
}

async function createStore(config: GatewayConfig): Promise<{ store: Store; fallback: boolean }> {
  if (!config.databaseUrl) return { store: new MemoryStore(), fallback: true };
  const postgres = new PostgresStore(config.databaseUrl);
  try {
    await postgres.init();
    return { store: postgres, fallback: false };
  } catch {
    await postgres.close().catch(() => undefined);
    // DB 연결 실패 시 메모리로 폴백하되 /ready와 대시보드에 정직하게 노출합니다.
    return { store: new MemoryStore(), fallback: true };
  }
}

async function createKv(config: GatewayConfig): Promise<{ kv: KvStore; fallback: boolean }> {
  if (!config.redisUrl) return { kv: new MemoryKv(), fallback: true };
  const redis = new RedisKv(config.redisUrl);
  try {
    await redis.init();
    return { kv: redis, fallback: false };
  } catch {
    await redis.close().catch(() => undefined);
    return { kv: new MemoryKv(), fallback: true };
  }
}

/** 프록시 본문 중 버퍼링이 필요한 경우(암호화·필드·gzip)인지 판단합니다. */
function needsBufferedBody(request: FastifyRequest): boolean {
  const headers = request.headers;
  return Boolean(
    headers['x-sunset-encrypted']
    || headers['x-sunset-encrypted-fields']
    || headers['x-sunset-content-encoding'] === 'gzip',
  );
}

function isProxyPath(request: FastifyRequest): boolean {
  return request.url.startsWith('/gw/');
}

/** 스트림 본문에 용량 상한을 걸어 초과 시 오류를 표시합니다(버퍼링 없음). */
function limitStream(request: FastifyRequest, payload: Readable, limit: number): Readable {
  let total = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > limit) {
        const error = new Error('본문 용량 제한을 초과했습니다.');
        (request as FastifyRequest & { bodyStreamError?: Error }).bodyStreamError = error;
        callback(error);
        return;
      }
      callback(null, chunk);
    },
  });
  payload.on('error', (error) => transform.destroy(error));
  // 본문을 소비하지 않고 거부하는 경로(용량 사전 검사 등)에서도
  // 스트림 오류가 프로세스 예외로 번지지 않게 합니다.
  transform.on('error', () => undefined);
  return payload.pipe(transform);
}

function collectBody(
  payload: Readable,
  limit: number,
  done: (error: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  let finished = false;
  const finish = (error: Error | null, body?: Buffer) => {
    if (finished) return;
    finished = true;
    done(error, body);
  };
  payload.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > limit) {
      const error = new Error('본문 용량 제한을 초과했습니다.') as Error & { statusCode: number };
      error.statusCode = 413;
      payload.destroy();
      finish(error);
      return;
    }
    chunks.push(chunk);
  });
  payload.on('end', () => finish(null, Buffer.concat(chunks)));
  payload.on('error', (error) => finish(error));
}

export async function buildApp(overrides: Partial<GatewayConfig> = {}): Promise<BuiltApp> {
  const config = loadConfig(overrides);
  const { store, fallback: storeFallback } = await createStore(config);
  const { kv, fallback: kvFallback } = await createKv(config);
  const status: DependencyStatus = {
    store: store.kind,
    storeConfigured: Boolean(config.databaseUrl),
    storeFallback,
    kv: kv.kind,
    kvConfigured: Boolean(config.redisUrl),
    kvFallback,
  };
  const ctx = createContext({
    config,
    store,
    kv,
    settings: new SettingsService(store),
    status,
  });

  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: config.bodyLimitBytes,
    // Fastify는 홉 수 숫자를 받지 않으므로 양수는 true로 해석합니다.
    trustProxy: typeof config.trustProxy === 'number' ? config.trustProxy > 0 : config.trustProxy,
  });

  // CORS: 기본은 어떤 오리진도 반사하지 않습니다. CORS_ORIGINS에 콘솔 오리진을 명시하십시오.
  await app.register(cors, {
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    credentials: config.corsOrigins.length > 0 && !config.corsOrigins.includes('*'),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['x-request-id', 'x-sunset-duration-ms', 'x-sunset-encrypted', 'retry-after', 'content-disposition'],
  });
  await app.register(cookie);
  await app.register(multipart, {
    // 실제 용량·확장자 제한은 설정(upload.*)으로 스트리밍 중 검사합니다.
    limits: { fileSize: 1024 * 1024 * 1024, files: 20 },
  });

  // 본문 파서: 일반 프록시 본문은 스트림으로 넘기고(버퍼링 없음),
  // 암호화·필드·gzip·관리자 JSON만 버퍼링해 해석합니다.
  app.addContentTypeParser('application/json', (request, payload, done) => {
    if (isProxyPath(request) && !needsBufferedBody(request)) {
      done(null, limitStream(request, payload, config.bodyLimitBytes));
      return;
    }
    collectBody(payload, config.bodyLimitBytes, (error, body) => {
      if (error) {
        done(error);
        return;
      }
      const text = body?.toString('utf8') ?? '';
      if (!text.trim()) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(text) as unknown);
      } catch {
        const parseError = new Error('JSON 본문 형식이 올바르지 않습니다.') as Error & { statusCode: number };
        parseError.statusCode = 400;
        done(parseError);
      }
    });
  });
  app.addContentTypeParser(
    'application/vnd.sunset.encrypted',
    (request, payload, done) => {
      collectBody(payload, config.bodyLimitBytes, (error, body) => done(error, body));
    },
  );
  app.addContentTypeParser('*', (request, payload, done) => {
    if (isProxyPath(request) && needsBufferedBody(request)) {
      collectBody(payload, config.bodyLimitBytes, (error, body) => done(error, body));
      return;
    }
    if (isProxyPath(request)) {
      done(null, limitStream(request, payload, config.bodyLimitBytes));
      return;
    }
    collectBody(payload, config.bodyLimitBytes, (error, body) => done(error, body));
  });

  // 요청 추적 ID와 진행 중 요청 수(우아한 종료 판단) 관리
  app.addHook('onRequest', async (request, reply) => {
    ctx.inFlight += 1;
    request.requestId = resolveRequestId(request.headers['x-request-id']);
    reply.header('x-request-id', request.requestId);
  });
  app.addHook('onResponse', async () => {
    ctx.inFlight = Math.max(0, ctx.inFlight - 1);
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      const retryAfter = (error as ApiError & { retryAfter?: number }).retryAfter;
      if (retryAfter) reply.header('retry-after', String(retryAfter));
      return reply.status(error.status).send({
        error: { code: error.code, message: error.message },
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
    if (statusCode < 500) {
      return reply.status(statusCode).send({
        error: {
          code: statusCode === 413 ? 'BODY_TOO_LARGE' : 'BAD_REQUEST',
          message: (error as Error).message,
        },
      });
    }
    app.log.error({ err: error }, '처리되지 않은 오류');
    return reply.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: '서버 내부 오류가 발생했습니다.' },
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send({
      error: { code: 'NOT_FOUND', message: '요청한 경로를 찾을 수 없습니다.' },
    });
  });

  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerResourceRoutes(app, ctx);
  registerLogRoutes(app, ctx);
  registerAdminRoutes(app, ctx);
  registerProxy(app, ctx);

  ctx.sync.start();
  app.addHook('onClose', async () => {
    ctx.sync.stop();
    await ctx.logQueue.flush().catch(() => undefined);
    await ctx.sync.flush().catch(() => undefined);
    await ctx.tracer.flush().catch(() => undefined);
    await store.close().catch(() => undefined);
    await kv.close().catch(() => undefined);
  });

  await seed(ctx);
  ctx.snapshot.invalidate();
  await app.ready();
  return { app, ctx };
}
