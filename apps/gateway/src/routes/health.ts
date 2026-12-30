import type { FastifyInstance } from 'fastify';
import { requirePermission } from '../auth/auth.js';
import { circuitStateLabel } from '../proxy/proxy.js';
import { flushRequestLogs, type AppContext } from '../context.js';

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/health', async (_request, reply) => {
    return reply.send({ status: 'ok', service: 'sunset-gateway', timestamp: new Date().toISOString() });
  });

  app.get('/ready', async (_request, reply) => {
    const kvAlive = await ctx.kv.ping().catch(() => false);
    const degraded = ctx.status.storeFallback || ctx.status.kvFallback || !kvAlive;
    // 구성한 의존성(DB/Redis)이 폴백·사망 상태면 준비되지 않은 것으로 503을 반환합니다.
    // 구성 자체가 없는 개발 모드는 degraded로 알리되 트래픽은 받습니다.
    const configuredDown = (ctx.status.storeConfigured && ctx.status.storeFallback)
      || (ctx.status.kvConfigured && (ctx.status.kvFallback || !kvAlive));
    return reply.status(configuredDown ? 503 : 200).send({
      status: degraded ? 'degraded' : 'ok',
      ready: !configuredDown,
      timestamp: new Date().toISOString(),
      dependencies: {
        database: {
          kind: ctx.status.store,
          configured: ctx.status.storeConfigured,
          fallback: ctx.status.storeFallback,
        },
        redis: {
          kind: ctx.status.kv,
          configured: ctx.status.kvConfigured,
          fallback: ctx.status.kvFallback,
          alive: kvAlive,
        },
      },
      warnings: [
        ...(ctx.config.jwtSecret === 'sunset-gateway-dev-secret-change-me'
          ? ['JWT_SECRET이 개발용 기본값입니다. 운영에서는 반드시 교체하십시오.']
          : []),
        ...(ctx.status.storeFallback
          ? ['DATABASE_URL이 없거나 연결에 실패해 메모리 저장소를 사용 중입니다. 재시작 시 데이터가 사라집니다.']
          : []),
        ...(ctx.status.kvFallback
          ? ['REDIS_URL이 없거나 연결에 실패해 메모리 폴백을 사용 중입니다(속도 제한·세션은 단일 인스턴스 기준).']
          : []),
      ],
    });
  });

  /**
   * Prometheus 메트릭. 정책: METRICS_TOKEN이 설정되면 Bearer/x-metrics-token 인증 필수,
   * 설정되지 않으면 루프백(내부)에서만 접근 가능합니다.
   */
  app.get('/metrics', async (request, reply) => {
    if (ctx.config.metricsToken) {
      const auth = request.headers.authorization;
      const token = auth?.startsWith('Bearer ')
        ? auth.slice('Bearer '.length)
        : request.headers['x-metrics-token'];
      if (token !== ctx.config.metricsToken) {
        return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '메트릭 토큰이 필요합니다.' } });
      }
    } else if (!isLoopback(request.ip)) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: '메트릭은 내부 전용입니다. METRICS_TOKEN을 설정하십시오.' },
      });
    }
    const routes = await ctx.store.list('routes');
    const circuitsOpen = routes.filter(
      (route) => circuitStateLabel(ctx, route.slug) === 'open',
    ).length;
    return reply
      .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(ctx.metrics.render({
        circuitsOpen,
        status: ctx.status,
        logQueueDepth: ctx.logQueue.depth,
        responseCacheEntries: ctx.responseCache.size,
        keyCacheEntries: ctx.keyCache.size,
      }));
  });

  app.get(
    '/api/dashboard/summary',
    { preHandler: requirePermission(ctx, 'dashboard:view') },
    async (_request, reply) => {
      await flushRequestLogs(ctx);
      const [routes, clients, users, logs] = await Promise.all([
        ctx.store.list('routes'),
        ctx.store.list('clients'),
        ctx.store.list('users'),
        ctx.store.list('requestLogs'),
      ]);
      const since = Date.now() - 24 * 60 * 60 * 1000;
      const recent = logs.filter((log) => new Date(log.createdAt).getTime() >= since);
      const errors = recent.filter((log) => log.statusCode >= 400).length;
      const avgDuration = recent.length
        ? Math.round(recent.reduce((sum, log) => sum + log.durationMs, 0) / recent.length)
        : 0;

      const countBy = (key: (log: (typeof recent)[number]) => string) => {
        const map = new Map<string, number>();
        for (const log of recent) map.set(key(log), (map.get(key(log)) ?? 0) + 1);
        return [...map.entries()]
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 5);
      };

      return reply.send({
        routes: { total: routes.length, enabled: routes.filter((r) => r.enabled).length },
        clients: { total: clients.length, enabled: clients.filter((c) => c.enabled).length },
        users: { total: users.length },
        requests24h: recent.length,
        errors24h: errors,
        errorRate24h: recent.length ? Math.round((errors / recent.length) * 1000) / 10 : 0,
        avgDurationMs24h: avgDuration,
        topRoutes: countBy((log) => log.routeSlug),
        topClients: countBy((log) => log.clientAppId ?? '(익명)'),
        recentLogs: [...logs]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 10),
        circuits: routes.map((route) => ({
          slug: route.slug,
          state: circuitStateLabel(ctx, route.slug),
        })),
        system: {
          store: ctx.status.store,
          storeFallback: ctx.status.storeFallback,
          kv: ctx.status.kv,
          kvFallback: ctx.status.kvFallback,
          uptimeSeconds: Math.floor((Date.now() - ctx.metrics.startedAt) / 1000),
          logQueueDepth: ctx.logQueue.depth,
          logDropped: ctx.logQueue.dropped,
          responseCacheEntries: ctx.responseCache.size,
          keyCacheEntries: ctx.keyCache.size,
        },
      });
    },
  );
}
