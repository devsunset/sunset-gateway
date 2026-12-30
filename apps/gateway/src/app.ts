import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type GatewayConfig } from './config.js';
import { Metrics, type AppContext, type DependencyStatus } from './context.js';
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
  const ctx: AppContext = {
    config,
    store,
    kv,
    settings: new SettingsService(store),
    status,
    metrics: new Metrics(),
    circuits: new Map(),
  };

  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: 50 * 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: 100 * 1024 * 1024, files: 20 },
  });

  // JSON 외 본문은 원본 버퍼로 받아 프록시가 그대로 중계합니다.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  // 요청 추적 ID: 수용/생성 후 모든 응답 헤더에 실어줍니다.
  app.addHook('onRequest', async (request, reply) => {
    request.requestId = resolveRequestId(request.headers['x-request-id']);
    reply.header('x-request-id', request.requestId);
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
        error: { code: 'BAD_REQUEST', message: (error as Error).message },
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

  app.addHook('onClose', async () => {
    await store.close().catch(() => undefined);
    await kv.close().catch(() => undefined);
  });

  await seed(ctx);
  await app.ready();
  return { app, ctx };
}
