import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../auth/auth.js';
import type { AppContext } from '../context.js';
import { badRequest, conflict, notFound } from '../errors.js';
import type { ClientDoc, RouteDoc } from '../types.js';
import {
  encryptAtRest, newId, nowIso, paginate, parsePageQuery, sha256Hex, validateUpstreamUrl,
} from '../util.js';
import { audit, parseBody, publicClient, publicRoute } from './helpers.js';

const routeSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/, 'slug는 소문자·숫자·-·_만 허용합니다.'),
  name: z.string().min(1).max(120),
  description: z.string().max(500).default(''),
  upstreamUrl: z.string().min(1).max(500),
  upstreamPath: z.string().max(500).default(''),
  methods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])).default(
    ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  ),
  authRequired: z.boolean().default(true),
  sessionRequired: z.boolean().default(false),
  requireEncryption: z.boolean().default(false),
  rateLimitPerMinute: z.number().int().min(0).max(1000000).default(600),
  timeoutMs: z.number().int().min(100).max(300000).default(10000),
  retryCount: z.number().int().min(0).max(5).default(0),
  stripPrefix: z.boolean().default(true),
  enabled: z.boolean().default(true),
  tags: z.array(z.string().max(50)).max(20).default([]),
  headers: z.record(z.string(), z.string()).default({}),
  healthPath: z.string().max(500).default('/health'),
});

const clientSchema = z.object({
  name: z.string().min(1).max(120),
  appId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  description: z.string().max(500).default(''),
  enabled: z.boolean().default(true),
  allowedRouteSlugs: z.array(z.string().max(64)).max(100).default([]),
  rateLimitPerMinute: z.number().int().min(0).max(1000000).default(600),
});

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
    const body = parseBody(routeSchema, request.body);
    const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
    try {
      validateUpstreamUrl(body.upstreamUrl, allowPrivate);
    } catch (error) {
      throw badRequest((error as Error).message, 'UPSTREAM_INVALID');
    }
    const routes = await ctx.store.list('routes');
    if (routes.some((route) => route.slug === body.slug)) {
      throw conflict(`이미 존재하는 slug입니다: ${body.slug}`);
    }
    const now = nowIso();
    const route: RouteDoc = {
      ...body,
      id: newId(),
      lastHealthStatus: 'unknown',
      lastHealthAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.store.put('routes', route);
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
    const body = parseBody(routeSchema.partial(), request.body);
    const merged = { ...existing, ...body };
    const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
    try {
      validateUpstreamUrl(merged.upstreamUrl, allowPrivate);
    } catch (error) {
      throw badRequest((error as Error).message, 'UPSTREAM_INVALID');
    }
    const routes = await ctx.store.list('routes');
    if (routes.some((route) => route.slug === merged.slug && route.id !== id)) {
      throw conflict(`이미 존재하는 slug입니다: ${merged.slug}`);
    }
    const updated: RouteDoc = { ...merged, id, updatedAt: nowIso() };
    await ctx.store.put('routes', updated);
    await audit(ctx, request, 'route.update', 'route', id, `라우트 수정: ${updated.slug}`);
    return reply.send(publicRoute(ctx, updated));
  });

  app.delete('/api/routes/:id', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('routes', id);
    if (!existing) throw notFound('라우트를 찾을 수 없습니다.');
    await ctx.store.remove('routes', id);
    ctx.circuits.delete(existing.slug);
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
    await audit(ctx, request, 'route.toggle', 'route', id, `라우트 ${route.enabled ? '활성화' : '비활성화'}: ${route.slug}`);
    return reply.send(publicRoute(ctx, route));
  });

  app.post('/api/routes/:id/health-check', { preHandler: requirePermission(ctx, 'routes:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const route = await ctx.store.get('routes', id);
    if (!route) throw notFound('라우트를 찾을 수 없습니다.');
    const startedAt = Date.now();
    let ok = false;
    let status: number | null = null;
    let errorMessage: string | null = null;
    try {
      const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
      const base = validateUpstreamUrl(route.upstreamUrl, allowPrivate);
      const healthPath = route.healthPath.startsWith('/') ? route.healthPath : `/${route.healthPath}`;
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
    route.lastHealthStatus = ok ? 'up' : 'down';
    route.lastHealthAt = nowIso();
    route.updatedAt = nowIso();
    await ctx.store.put('routes', route);
    await audit(ctx, request, 'route.health-check', 'route', id, `헬스체크 ${route.slug}: ${ok ? '정상' : '실패'}`);
    return reply.send({
      ok,
      status,
      durationMs: Date.now() - startedAt,
      checkedAt: route.lastHealthAt,
      error: errorMessage,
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
    const body = parseBody(clientSchema, request.body);
    const clients = await ctx.store.list('clients');
    if (clients.some((client) => client.appId === body.appId)) {
      throw conflict(`이미 존재하는 appId입니다: ${body.appId}`);
    }
    const now = nowIso();
    const client: ClientDoc = {
      ...body, id: newId(), apiKeys: [], encryptionKeyEncrypted: null,
      createdAt: now, updatedAt: now,
    };
    await ctx.store.put('clients', client);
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
    const body = parseBody(clientSchema.partial(), request.body);
    const merged = { ...existing, ...body };
    const clients = await ctx.store.list('clients');
    if (clients.some((client) => client.appId === merged.appId && client.id !== id)) {
      throw conflict(`이미 존재하는 appId입니다: ${merged.appId}`);
    }
    const updated: ClientDoc = { ...merged, id, updatedAt: nowIso() };
    await ctx.store.put('clients', updated);
    await audit(ctx, request, 'client.update', 'client', id, `클라이언트 수정: ${updated.appId}`);
    return reply.send(publicClient(updated));
  });

  app.delete('/api/clients/:id', { preHandler: requirePermission(ctx, 'clients:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.store.get('clients', id);
    if (!existing) throw notFound('클라이언트를 찾을 수 없습니다.');
    await ctx.store.remove('clients', id);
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
      const encryptionKey = randomBytes(32).toString('base64');
      client.encryptionKeyEncrypted = encryptAtRest(encryptionKey, ctx.config.jwtSecret);
      client.updatedAt = nowIso();
      await ctx.store.put('clients', client);
      await audit(ctx, request, 'client.encryption-key.issue', 'client', id, `암호화 키 발급: ${client.appId}`);
      // 평문 암호화 키는 이 응답에서 한 번만 반환합니다. 저장은 서버 비밀값으로 암호화됩니다.
      return reply.status(201).send({
        encryptionKey,
        hasEncryptionKey: true,
        client: publicClient(client),
      });
    },
  );
}
