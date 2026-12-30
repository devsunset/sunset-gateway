import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../auth/auth.js';
import { invalidateSnapshot, type AppContext } from '../context.js';
import { keyFingerprint } from '../crypto.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { circuitKey } from '../proxy/proxy.js';
import {
  normalizeEncryptionMode, routeUpstreams,
  type ClientDoc, type EncryptionMode, type RouteDoc,
} from '../types.js';
import {
  encryptAtRest, forbiddenCustomHeader, newId, nowIso, paginate, parsePageQuery,
  sha256Hex, validateUpstreamUrlResolved,
} from '../util.js';
import { audit, parseBody, publicClient, publicRoute } from './helpers.js';

const upstreamSchema = z.object({
  url: z.string().min(1).max(500),
  weight: z.number().int().min(1).max(1000).default(1),
  enabled: z.boolean().default(true),
});

const routeFields = {
  slug: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/, 'slug는 소문자·숫자·-·_만 허용합니다.'),
  name: z.string().min(1).max(120),
  description: z.string().max(500),
  upstreamUrl: z.string().min(1).max(500),
  upstreams: z.array(upstreamSchema).max(20),
  upstreamPath: z.string().max(500),
  methods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])),
  authRequired: z.boolean(),
  sessionRequired: z.boolean(),
  requireEncryption: z.boolean(),
  encryptionMode: z.enum(['off', 'optional', 'required']),
  cacheTtlSeconds: z.number().int().min(0).max(86400),
  compressResponse: z.boolean(),
  rateLimitPerMinute: z.number().int().min(0).max(1000000),
  timeoutMs: z.number().int().min(100).max(300000),
  retryCount: z.number().int().min(0).max(5),
  stripPrefix: z.boolean(),
  enabled: z.boolean(),
  tags: z.array(z.string().max(50)).max(20),
  headers: z.record(z.string(), z.string()),
  healthPath: z.string().max(500),
};

const routeCreateSchema = z.object({
  slug: routeFields.slug,
  name: routeFields.name,
  description: routeFields.description.default(''),
  upstreamUrl: routeFields.upstreamUrl,
  upstreams: routeFields.upstreams.optional(),
  upstreamPath: routeFields.upstreamPath.default(''),
  methods: routeFields.methods.default(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  authRequired: routeFields.authRequired.default(true),
  sessionRequired: routeFields.sessionRequired.default(false),
  requireEncryption: routeFields.requireEncryption.optional(),
  // 신규 라우트 기본값은 off(TLS 전제)입니다.
  encryptionMode: routeFields.encryptionMode.optional(),
  cacheTtlSeconds: routeFields.cacheTtlSeconds.default(0),
  compressResponse: routeFields.compressResponse.default(true),
  rateLimitPerMinute: routeFields.rateLimitPerMinute.default(600),
  timeoutMs: routeFields.timeoutMs.default(10000),
  retryCount: routeFields.retryCount.default(0),
  stripPrefix: routeFields.stripPrefix.default(true),
  enabled: routeFields.enabled.default(true),
  tags: routeFields.tags.default([]),
  headers: routeFields.headers.default({}),
  healthPath: routeFields.healthPath.default('/health'),
});

// 수정 스키마는 기본값을 넣지 않습니다(부분 수정이 다른 필드를 덮지 않게).
const routeUpdateSchema = z.object({
  slug: routeFields.slug.optional(),
  name: routeFields.name.optional(),
  description: routeFields.description.optional(),
  upstreamUrl: routeFields.upstreamUrl.optional(),
  upstreams: routeFields.upstreams.optional(),
  upstreamPath: routeFields.upstreamPath.optional(),
  methods: routeFields.methods.optional(),
  authRequired: routeFields.authRequired.optional(),
  sessionRequired: routeFields.sessionRequired.optional(),
  requireEncryption: routeFields.requireEncryption.optional(),
  encryptionMode: routeFields.encryptionMode.optional(),
  cacheTtlSeconds: routeFields.cacheTtlSeconds.optional(),
  compressResponse: routeFields.compressResponse.optional(),
  rateLimitPerMinute: routeFields.rateLimitPerMinute.optional(),
  timeoutMs: routeFields.timeoutMs.optional(),
  retryCount: routeFields.retryCount.optional(),
  stripPrefix: routeFields.stripPrefix.optional(),
  enabled: routeFields.enabled.optional(),
  tags: routeFields.tags.optional(),
  headers: routeFields.headers.optional(),
  healthPath: routeFields.healthPath.optional(),
});

const clientFields = {
  name: z.string().min(1).max(120),
  appId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  description: z.string().max(500),
  enabled: z.boolean(),
  allowedRouteSlugs: z.array(z.string().max(64)).max(100),
  rateLimitPerMinute: z.number().int().min(0).max(1000000),
};

const clientCreateSchema = z.object({
  name: clientFields.name,
  appId: clientFields.appId,
  description: clientFields.description.default(''),
  enabled: clientFields.enabled.default(true),
  allowedRouteSlugs: clientFields.allowedRouteSlugs.default([]),
  rateLimitPerMinute: clientFields.rateLimitPerMinute.default(600),
});

const clientUpdateSchema = z.object({
  name: clientFields.name.optional(),
  appId: clientFields.appId.optional(),
  description: clientFields.description.optional(),
  enabled: clientFields.enabled.optional(),
  allowedRouteSlugs: clientFields.allowedRouteSlugs.optional(),
  rateLimitPerMinute: clientFields.rateLimitPerMinute.optional(),
});

function resolveMode(
  input: { encryptionMode?: EncryptionMode; requireEncryption?: boolean },
  fallback: EncryptionMode,
): EncryptionMode {
  if (input.encryptionMode) return input.encryptionMode;
  if (input.requireEncryption !== undefined) {
    return input.requireEncryption ? 'required' : 'optional';
  }
  return fallback;
}

async function validateRouteDoc(ctx: AppContext, route: RouteDoc): Promise<void> {
  const forbidden = forbiddenCustomHeader(route.headers ?? {});
  if (forbidden) {
    throw badRequest(
      `커스텀 헤더로 사용할 수 없는 헤더입니다: ${forbidden}`,
      'HEADER_FORBIDDEN',
    );
  }
  const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
  try {
    for (const upstream of routeUpstreams(route)) {
      await validateUpstreamUrlResolved(upstream.url, allowPrivate);
    }
  } catch (error) {
    throw badRequest((error as Error).message, 'UPSTREAM_INVALID');
  }
}

export function registerResourceRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------- 라우트 ----------
  app.get('/api/routes', { preHandler: requirePermission(ctx, 'routes:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    let routes = await ctx.store.list('routes');
    if (query.enabled !== undefined) {
      const enabled = query.enabled === 'true';
      routes = routes.filter((route) => route.enabled === enabled);
    }
    if (typeof query.tag === 'string' && query.tag) {
      routes = routes.filter((route) => route.tags.includes(query.tag as string));
    }
    const page = paginate(
      routes.map((route) => publicRoute(ctx, route) as unknown as Record<string, unknown>),
      parsePageQuery(query, 'slug'),
      ['slug', 'name', 'description', 'upstreamUrl'],
    );
    return reply.send(page);
  });

  app.post('/api/routes', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const body = parseBody(routeCreateSchema, request.body);
    const routes = await ctx.store.list('routes');
    if (routes.some((route) => route.slug === body.slug)) {
      throw conflict(`이미 존재하는 slug입니다: ${body.slug}`);
    }
    const now = nowIso();
    const encryptionMode = resolveMode(body, 'off');
    const route: RouteDoc = {
      ...body,
      encryptionMode,
      requireEncryption: encryptionMode === 'required',
      id: newId(),
      lastHealthStatus: 'unknown',
      lastHealthAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await validateRouteDoc(ctx, route);
    await ctx.store.put('routes', route);
    invalidateSnapshot(ctx, route.slug);
    await audit(ctx, request, 'route.create', 'route', route.id, `라우트 생성: ${route.slug}`);
    return reply.status(201).send(publicRoute(ctx, route));
  });

  app.get('/api/routes/:id', { preHandler: requirePermission(ctx, 'routes:view') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const route = await ctx.store.get('routes', id);
    if (!route) throw notFound('라우트를 찾을 수 없습니다.');
    return reply.send(publicRoute(ctx, route));
  });

  app.put('/api/routes/:id', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('routes', id);
    if (!existing) throw notFound('라우트를 찾을 수 없습니다.');
    const body = parseBody(routeUpdateSchema, request.body);
    const encryptionMode = resolveMode(body, normalizeEncryptionMode(existing));
    const updated: RouteDoc = {
      ...existing,
      ...body,
      encryptionMode,
      requireEncryption: encryptionMode === 'required',
      id,
      updatedAt: nowIso(),
    };
    await validateRouteDoc(ctx, updated);
    const routes = await ctx.store.list('routes');
    if (routes.some((route) => route.slug === updated.slug && route.id !== id)) {
      throw conflict(`이미 존재하는 slug입니다: ${updated.slug}`);
    }
    await ctx.store.put('routes', updated);
    invalidateSnapshot(ctx, updated.slug);
    if (existing.slug !== updated.slug) invalidateSnapshot(ctx, existing.slug);
    await audit(ctx, request, 'route.update', 'route', id, `라우트 수정: ${updated.slug}`);
    return reply.send(publicRoute(ctx, updated));
  });

  app.delete('/api/routes/:id', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('routes', id);
    if (!existing) throw notFound('라우트를 찾을 수 없습니다.');
    await ctx.store.remove('routes', id);
    for (const map of [ctx.circuits, ctx.upstreamHealth, ctx.lbCurrentWeights]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${existing.slug}|`)) map.delete(key);
      }
    }
    invalidateSnapshot(ctx, existing.slug);
    await audit(ctx, request, 'route.delete', 'route', id, `라우트 삭제: ${existing.slug}`);
    return reply.send({ ok: true });
  });

  app.post('/api/routes/:id/toggle', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const route = await ctx.store.get('routes', id);
    if (!route) throw notFound('라우트를 찾을 수 없습니다.');
    const body = (request.body ?? {}) as { enabled?: boolean };
    route.enabled = typeof body.enabled === 'boolean' ? body.enabled : !route.enabled;
    route.updatedAt = nowIso();
    await ctx.store.put('routes', route);
    invalidateSnapshot(ctx, route.slug);
    await audit(ctx, request, 'route.toggle', 'route', id, `라우트 ${route.enabled ? '활성화' : '비활성화'}: ${route.slug}`);
    return reply.send(publicRoute(ctx, route));
  });

  app.post('/api/routes/:id/health-check', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const route = await ctx.store.get('routes', id);
    if (!route) throw notFound('라우트를 찾을 수 없습니다.');
    const startedAt = Date.now();
    const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
    const healthPath = route.healthPath.startsWith('/') ? route.healthPath : `/${route.healthPath}`;
    // 전체 업스트림을 검사해 업스트림별 결과를 반환하고 분산 제외 상태에 반영합니다.
    const results = await Promise.all(routeUpstreams(route).map(async (upstream) => {
      const upstreamStarted = Date.now();
      let ok = false;
      let status: number | null = null;
      let errorMessage: string | null = null;
      try {
        const base = await validateUpstreamUrlResolved(upstream.url, allowPrivate);
        const response = await fetch(`${base.origin}${healthPath}`, {
          method: 'GET',
          headers: { 'x-request-id': request.requestId ?? '' },
          signal: AbortSignal.timeout(Math.min(Math.max(route.timeoutMs, 1000), 10000)),
        });
        status = response.status;
        ok = response.status < 400;
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        errorMessage = (error as Error).message;
      }
      ctx.upstreamHealth.set(circuitKey(route.slug, upstream.url), ok ? 'up' : 'down');
      return {
        url: upstream.url,
        weight: upstream.weight,
        enabled: upstream.enabled,
        ok,
        status,
        durationMs: Date.now() - upstreamStarted,
        error: errorMessage,
      };
    }));
    const checkedAt = nowIso();
    const anyUp = results.some((result) => result.ok && result.enabled);
    route.upstreams = routeUpstreams(route).map((upstream, index) => ({
      ...upstream,
      lastHealthStatus: results[index].ok ? 'up' as const : 'down' as const,
      lastHealthAt: checkedAt,
    }));
    route.lastHealthStatus = anyUp ? 'up' : 'down';
    route.lastHealthAt = checkedAt;
    route.updatedAt = checkedAt;
    await ctx.store.put('routes', route);
    invalidateSnapshot(ctx, route.slug);
    await audit(ctx, request, 'route.health-check', 'route', id, `헬스체크 ${route.slug}: ${anyUp ? '정상' : '실패'} (업스트림 ${results.filter((r) => r.ok).length}/${results.length})`);
    return reply.send({
      ok: anyUp,
      status: results[0]?.status ?? null,
      durationMs: Date.now() - startedAt,
      checkedAt,
      error: results.find((result) => result.error)?.error ?? null,
      upstreams: results,
      route: publicRoute(ctx, route),
    });
  });

  // ---------- 클라이언트 ----------
  app.get('/api/clients', { preHandler: requirePermission(ctx, 'clients:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    let clients = await ctx.store.list('clients');
    if (query.enabled !== undefined) {
      const enabled = query.enabled === 'true';
      clients = clients.filter((client) => client.enabled === enabled);
    }
    const page = paginate(
      clients.map((client) => publicClient(client) as unknown as Record<string, unknown>),
      parsePageQuery(query, 'name'),
      ['name', 'appId', 'description'],
    );
    return reply.send(page);
  });

  app.post('/api/clients', { preHandler: requirePermission(ctx, 'clients:manage') }, async (request, reply) => {
    const body = parseBody(clientCreateSchema, request.body);
    const clients = await ctx.store.list('clients');
    if (clients.some((client) => client.appId === body.appId)) {
      throw conflict(`이미 존재하는 appId입니다: ${body.appId}`);
    }
    const now = nowIso();
    const client: ClientDoc = {
      ...body, id: newId(), apiKeys: [], encryptionKeyEncrypted: null,
      encryptionKeyVersion: 0, encryptionKeyFingerprint: null, encryptionKeyIssuedAt: null,
      createdAt: now, updatedAt: now,
    };
    await ctx.store.put('clients', client);
    invalidateSnapshot(ctx);
    await audit(ctx, request, 'client.create', 'client', client.id, `클라이언트 생성: ${client.appId}`);
    return reply.status(201).send(publicClient(client));
  });

  app.get('/api/clients/:id', { preHandler: requirePermission(ctx, 'clients:view') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const client = await ctx.store.get('clients', id);
    if (!client) throw notFound('클라이언트를 찾을 수 없습니다.');
    return reply.send(publicClient(client));
  });

  app.put('/api/clients/:id', { preHandler: requirePermission(ctx, 'clients:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('clients', id);
    if (!existing) throw notFound('클라이언트를 찾을 수 없습니다.');
    const body = parseBody(clientUpdateSchema, request.body);
    const updated: ClientDoc = { ...existing, ...body, id, updatedAt: nowIso() };
    const clients = await ctx.store.list('clients');
    if (clients.some((client) => client.appId === updated.appId && client.id !== id)) {
      throw conflict(`이미 존재하는 appId입니다: ${updated.appId}`);
    }
    await ctx.store.put('clients', updated);
    invalidateSnapshot(ctx);
    await audit(ctx, request, 'client.update', 'client', id, `클라이언트 수정: ${updated.appId}`);
    return reply.send(publicClient(updated));
  });

  app.delete('/api/clients/:id', { preHandler: requirePermission(ctx, 'clients:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('clients', id);
    if (!existing) throw notFound('클라이언트를 찾을 수 없습니다.');
    await ctx.store.remove('clients', id);
    ctx.keyCache.invalidateClient(id);
    invalidateSnapshot(ctx);
    await audit(ctx, request, 'client.delete', 'client', id, `클라이언트 삭제: ${existing.appId}`);
    return reply.send({ ok: true });
  });

  app.post('/api/clients/:id/api-keys', { preHandler: requirePermission(ctx, 'clients:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const client = await ctx.store.get('clients', id);
    if (!client) throw notFound('클라이언트를 찾을 수 없습니다.');
    const apiKey = `sg_${randomBytes(24).toString('base64url')}`;
    const keyDoc = {
      id: newId(),
      prefix: apiKey.slice(0, 12),
      hash: sha256Hex(apiKey),
      createdAt: nowIso(),
      lastUsedAt: null,
    };
    client.apiKeys.push(keyDoc);
    client.updatedAt = nowIso();
    await ctx.store.put('clients', client);
    invalidateSnapshot(ctx);
    await audit(ctx, request, 'client.api-key.issue', 'client', id, `API 키 발급: ${client.appId} (${keyDoc.prefix}…)`);
    // 평문 키는 이 응답에서 한 번만 반환합니다.
    return reply.status(201).send({
      apiKey,
      key: { id: keyDoc.id, prefix: keyDoc.prefix, createdAt: keyDoc.createdAt, lastUsedAt: null },
      client: publicClient(client),
    });
  });

  app.delete(
    '/api/clients/:id/api-keys/:keyId',
    { preHandler: requirePermission(ctx, 'clients:manage') },
    async (request, reply) => {
      const { id, keyId } = request.params as { id: string; keyId: string };
      const client = await ctx.store.get('clients', id);
      if (!client) throw notFound('클라이언트를 찾을 수 없습니다.');
      const before = client.apiKeys.length;
      client.apiKeys = client.apiKeys.filter((key) => key.id !== keyId);
      if (client.apiKeys.length === before) throw notFound('API 키를 찾을 수 없습니다.');
      client.updatedAt = nowIso();
      await ctx.store.put('clients', client);
      invalidateSnapshot(ctx);
      await audit(ctx, request, 'client.api-key.revoke', 'client', id, `API 키 폐기: ${client.appId}`);
      return reply.send({ ok: true, client: publicClient(client) });
    },
  );

  app.post(
    '/api/clients/:id/encryption-key',
    { preHandler: requirePermission(ctx, 'clients:manage') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const client = await ctx.store.get('clients', id);
      if (!client) throw notFound('클라이언트를 찾을 수 없습니다.');
      const keyBytes = randomBytes(32);
      const encryptionKey = keyBytes.toString('base64');
      client.encryptionKeyEncrypted = encryptAtRest(encryptionKey, ctx.config.jwtSecret);
      client.encryptionKeyVersion = (client.encryptionKeyVersion
        ?? (client.encryptionKeyEncrypted ? 1 : 0)) + 1;
      client.encryptionKeyFingerprint = keyFingerprint(keyBytes);
      client.encryptionKeyIssuedAt = nowIso();
      client.updatedAt = nowIso();
      await ctx.store.put('clients', client);
      // 키 교체 즉시 옛 키 캐시를 무효화합니다(옛 키 암호문은 이후 거부됩니다).
      ctx.keyCache.invalidateClient(id);
      invalidateSnapshot(ctx);
      await audit(ctx, request, 'client.encryption-key.issue', 'client', id, `암호화 키 발급: ${client.appId} (v${client.encryptionKeyVersion}, 지문 ${client.encryptionKeyFingerprint})`);
      // 평문 암호화 키는 이 응답에서 한 번만 반환합니다. 저장은 서버 비밀값으로 암호화됩니다.
      return reply.status(201).send({
        encryptionKey,
        hasEncryptionKey: true,
        encryptionKeyVersion: client.encryptionKeyVersion,
        encryptionKeyFingerprint: client.encryptionKeyFingerprint,
        encryptionKeyIssuedAt: client.encryptionKeyIssuedAt,
        client: publicClient(client),
      });
    },
  );
}
