import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword, publicUser, requirePermission } from '../auth/auth.js';
import { ALL_PERMISSIONS, PERMISSIONS, isPermissionCode } from '../auth/permissions.js';
import { analyze, externalAiConfigured } from '../ai/ai.js';
import type { AppContext } from '../context.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { SETTING_KEYS } from '../settings.js';
import type { PermissionCode, RoleDoc, UserDoc } from '../types.js';
import { newId, nowIso, paginate, parsePageQuery } from '../util.js';
import { audit, parseBody } from './helpers.js';

const userCreateSchema = z.object({
  username: z.string().min(2).max(100),
  displayName: z.string().min(1).max(100),
  password: z.string().min(8).max(200),
  roles: z.array(z.string()).default([]),
  roleIds: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
});

const userUpdateSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  roles: z.array(z.string()).optional(),
  roleIds: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
});

const roleSchema = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, '역할 이름은 대문자·숫자·_ 형식입니다.'),
  description: z.string().max(500).default(''),
  permissions: z.array(z.string()).default([]),
});

async function resolveRoleIds(
  ctx: AppContext,
  roleNames: string[],
  roleIds: string[],
): Promise<string[]> {
  const roles = await ctx.store.list('roles');
  const ids = new Set<string>();
  for (const id of roleIds) {
    if (!roles.some((role) => role.id === id)) throw badRequest(`존재하지 않는 역할입니다: ${id}`);
    ids.add(id);
  }
  for (const name of roleNames) {
    const role = roles.find((candidate) => candidate.name === name || candidate.id === name);
    if (!role) throw badRequest(`존재하지 않는 역할입니다: ${name}`);
    ids.add(role.id);
  }
  return [...ids];
}

async function assertNotLastSuperAdmin(ctx: AppContext, user: UserDoc): Promise<void> {
  const roles = await ctx.store.list('roles');
  const superAdmin = roles.find((role) => role.name === 'SUPER_ADMIN');
  if (!superAdmin || !user.roleIds.includes(superAdmin.id)) return;
  const users = await ctx.store.list('users');
  const others = users.filter(
    (candidate) => candidate.id !== user.id && candidate.enabled
      && candidate.roleIds.includes(superAdmin.id),
  );
  if (others.length === 0) {
    throw conflict('마지막 최고 관리자는 삭제·비활성화할 수 없습니다.');
  }
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---------- 사용자 ----------
  app.get('/api/users', { preHandler: requirePermission(ctx, 'users:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const [users, roles] = await Promise.all([ctx.store.list('users'), ctx.store.list('roles')]);
    const page = paginate(
      users.map((user) => publicUser(user, roles) as unknown as Record<string, unknown>),
      parsePageQuery(query, 'username'),
      ['username', 'displayName'],
    );
    return reply.send(page);
  });

  app.post('/api/users', { preHandler: requirePermission(ctx, 'users:manage') }, async (request, reply) => {
    const body = parseBody(userCreateSchema, request.body);
    const users = await ctx.store.list('users');
    if (users.some((user) => user.username === body.username)) {
      throw conflict(`이미 존재하는 사용자 이름입니다: ${body.username}`);
    }
    const roleIds = await resolveRoleIds(ctx, body.roles, body.roleIds);
    const now = nowIso();
    const user: UserDoc = {
      id: newId(),
      username: body.username,
      displayName: body.displayName,
      passwordHash: await hashPassword(body.password),
      roleIds,
      enabled: body.enabled,
      mustChangePassword: true,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await ctx.store.put('users', user);
    await audit(ctx, request, 'user.create', 'user', user.id, `사용자 생성: ${user.username}`);
    const roles = await ctx.store.list('roles');
    return reply.status(201).send(publicUser(user, roles));
  });

  app.get('/api/users/:id', { preHandler: requirePermission(ctx, 'users:view') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await ctx.store.get('users', id);
    if (!user) throw notFound('사용자를 찾을 수 없습니다.');
    const roles = await ctx.store.list('roles');
    return reply.send(publicUser(user, roles));
  });

  app.put('/api/users/:id', { preHandler: requirePermission(ctx, 'users:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await ctx.store.get('users', id);
    if (!user) throw notFound('사용자를 찾을 수 없습니다.');
    const body = parseBody(userUpdateSchema, request.body);
    if (body.displayName !== undefined) user.displayName = body.displayName;
    if (body.roles !== undefined || body.roleIds !== undefined) {
      user.roleIds = await resolveRoleIds(ctx, body.roles ?? [], body.roleIds ?? []);
    }
    if (body.enabled !== undefined) {
      if (!body.enabled) await assertNotLastSuperAdmin(ctx, user);
      user.enabled = body.enabled;
    }
    user.updatedAt = nowIso();
    await ctx.store.put('users', user);
    await audit(ctx, request, 'user.update', 'user', id, `사용자 수정: ${user.username}`);
    const roles = await ctx.store.list('roles');
    return reply.send(publicUser(user, roles));
  });

  app.delete('/api/users/:id', { preHandler: requirePermission(ctx, 'users:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (request.authUser?.id === id) throw forbidden('자기 자신은 삭제할 수 없습니다.');
    const user = await ctx.store.get('users', id);
    if (!user) throw notFound('사용자를 찾을 수 없습니다.');
    await assertNotLastSuperAdmin(ctx, user);
    await ctx.store.remove('users', id);
    await audit(ctx, request, 'user.delete', 'user', id, `사용자 삭제: ${user.username}`);
    return reply.send({ ok: true });
  });

  app.post(
    '/api/users/:id/reset-password',
    { preHandler: requirePermission(ctx, 'users:manage') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = await ctx.store.get('users', id);
      if (!user) throw notFound('사용자를 찾을 수 없습니다.');
      const body = parseBody(
        z.object({ newPassword: z.string().min(8).max(200).optional() }),
        request.body,
      );
      const temporaryPassword = body.newPassword ?? `Sg!${randomBytes(9).toString('base64url')}`;
      user.passwordHash = await hashPassword(temporaryPassword);
      user.mustChangePassword = true;
      user.updatedAt = nowIso();
      await ctx.store.put('users', user);
      await audit(ctx, request, 'user.reset-password', 'user', id, `비밀번호 초기화: ${user.username}`);
      return reply.send({
        ok: true,
        temporaryPassword: body.newPassword ? undefined : temporaryPassword,
        mustChangePassword: true,
      });
    },
  );

  // ---------- 역할·권한 ----------
  app.get('/api/permissions', { preHandler: requirePermission(ctx, 'roles:view') }, async (_request, reply) => {
    return reply.send({ items: PERMISSIONS, total: PERMISSIONS.length });
  });

  app.get('/api/roles', { preHandler: requirePermission(ctx, 'roles:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const roles = await ctx.store.list('roles');
    const page = paginate(
      roles as unknown as Record<string, unknown>[],
      parsePageQuery(query, 'name'),
      ['name', 'description'],
    );
    return reply.send(page);
  });

  app.post('/api/roles', { preHandler: requirePermission(ctx, 'roles:manage') }, async (request, reply) => {
    const body = parseBody(roleSchema, request.body);
    const permissions = body.permissions.filter(isPermissionCode);
    if (permissions.length !== body.permissions.length) {
      throw badRequest('알 수 없는 권한 코드가 포함되어 있습니다.');
    }
    const roles = await ctx.store.list('roles');
    if (roles.some((role) => role.name === body.name)) {
      throw conflict(`이미 존재하는 역할입니다: ${body.name}`);
    }
    const now = nowIso();
    const role: RoleDoc = {
      id: newId(), name: body.name, description: body.description,
      permissions, system: false, createdAt: now, updatedAt: now,
    };
    await ctx.store.put('roles', role);
    await audit(ctx, request, 'role.create', 'role', role.id, `역할 생성: ${role.name}`);
    return reply.status(201).send(role);
  });

  app.get('/api/roles/:id', { preHandler: requirePermission(ctx, 'roles:view') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const role = await ctx.store.get('roles', id);
    if (!role) throw notFound('역할을 찾을 수 없습니다.');
    return reply.send(role);
  });

  app.put('/api/roles/:id', { preHandler: requirePermission(ctx, 'roles:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const role = await ctx.store.get('roles', id);
    if (!role) throw notFound('역할을 찾을 수 없습니다.');
    const body = parseBody(roleSchema.partial(), request.body);
    if (role.name === 'SUPER_ADMIN') {
      // 최고 관리자 권한은 잠금 해제할 수 없습니다(자기 잠금 방지).
      role.permissions = [...ALL_PERMISSIONS];
      if (body.description !== undefined) role.description = body.description;
    } else {
      if (body.name !== undefined && body.name !== role.name) {
        if (role.system) throw forbidden('시스템 역할 이름은 변경할 수 없습니다.');
        const roles = await ctx.store.list('roles');
        if (roles.some((candidate) => candidate.name === body.name && candidate.id !== id)) {
          throw conflict(`이미 존재하는 역할입니다: ${body.name}`);
        }
        role.name = body.name;
      }
      if (body.description !== undefined) role.description = body.description;
      if (body.permissions !== undefined) {
        const permissions = body.permissions.filter(isPermissionCode);
        if (permissions.length !== body.permissions.length) {
          throw badRequest('알 수 없는 권한 코드가 포함되어 있습니다.');
        }
        role.permissions = permissions as PermissionCode[];
      }
    }
    role.updatedAt = nowIso();
    await ctx.store.put('roles', role);
    await audit(ctx, request, 'role.update', 'role', id, `역할 수정: ${role.name}`);
    return reply.send(role);
  });

  app.delete('/api/roles/:id', { preHandler: requirePermission(ctx, 'roles:manage') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const role = await ctx.store.get('roles', id);
    if (!role) throw notFound('역할을 찾을 수 없습니다.');
    if (role.system) throw forbidden('시스템 역할은 삭제할 수 없습니다.');
    const users = await ctx.store.list('users');
    if (users.some((user) => user.roleIds.includes(id))) {
      throw conflict('이 역할을 사용하는 사용자가 있어 삭제할 수 없습니다.');
    }
    await ctx.store.remove('roles', id);
    await audit(ctx, request, 'role.delete', 'role', id, `역할 삭제: ${role.name}`);
    return reply.send({ ok: true });
  });

  // ---------- 설정 ----------
  app.get('/api/settings', { preHandler: requirePermission(ctx, 'settings:view') }, async (_request, reply) => {
    return reply.send({ values: await ctx.settings.values() });
  });

  app.put('/api/settings', { preHandler: requirePermission(ctx, 'settings:manage') }, async (request, reply) => {
    const body = parseBody(
      z.object({ values: z.record(z.string(), z.unknown()) }),
      request.body,
    );
    const unknownKeys = Object.keys(body.values).filter((key) => !SETTING_KEYS.includes(key));
    if (unknownKeys.length > 0) {
      throw badRequest(`알 수 없는 설정 키입니다: ${unknownKeys.join(', ')}`);
    }
    for (const [key, value] of Object.entries(body.values)) {
      if (key.endsWith('PerMinute') || key.endsWith('Threshold') || key.endsWith('ResetMs')
        || key.endsWith('retentionDays') || key.endsWith('maxBytes') || key.endsWith('ttlMinutes')) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          throw badRequest(`설정값이 올바르지 않습니다: ${key}`);
        }
      }
      if ((key === 'ai.enabled' || key === 'gateway.allowPrivateUpstream') && typeof value !== 'boolean') {
        throw badRequest(`설정값이 올바르지 않습니다: ${key}`);
      }
    }
    const values = await ctx.settings.update(body.values);
    await audit(
      ctx, request, 'settings.update', 'settings', 'settings',
      `설정 변경: ${Object.keys(body.values).join(', ')}`,
    );
    return reply.send({ values });
  });

  // ---------- AI ----------
  app.get('/api/ai/status', { preHandler: requirePermission(ctx, 'ai:view') }, async (_request, reply) => {
    const suggestions = await ctx.store.list('suggestions');
    return reply.send({
      enabled: await ctx.settings.boolean('ai.enabled'),
      ruleBased: true,
      externalAi: externalAiConfigured(ctx),
      model: externalAiConfigured(ctx) ? ctx.config.aiModel : null,
      pendingSuggestions: suggestions.filter((s) => s.status === 'pending').length,
      note: externalAiConfigured(ctx)
        ? '규칙 기반 분석과 외부 AI 분석을 함께 사용합니다.'
        : '외부 AI 키가 없어 규칙 기반 분석만 동작합니다.',
    });
  });

  app.post('/api/ai/analyze', { preHandler: requirePermission(ctx, 'ai:manage') }, async (request, reply) => {
    if (!(await ctx.settings.boolean('ai.enabled'))) {
      throw forbidden('AI 분석이 설정에서 비활성화되어 있습니다.', 'AI_DISABLED');
    }
    const result = await analyze(ctx);
    await audit(
      ctx, request, 'ai.analyze', 'ai', null,
      `AI 분석 실행: 로그 ${result.analyzedLogs}건, 제안 ${result.created.length}건 생성`,
    );
    return reply.send({
      created: result.created,
      externalAi: result.externalAi,
      externalError: result.externalError,
      analyzedLogs: result.analyzedLogs,
    });
  });

  app.get('/api/ai/suggestions', { preHandler: requirePermission(ctx, 'ai:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    let suggestions = await ctx.store.list('suggestions');
    if (typeof query.status === 'string' && query.status) {
      suggestions = suggestions.filter((s) => s.status === query.status);
    }
    const page = paginate(
      suggestions as unknown as Record<string, unknown>[],
      parsePageQuery(query, 'createdAt'),
      ['title', 'description', 'type', 'routeSlug'],
    );
    return reply.send(page);
  });

  app.post(
    '/api/ai/suggestions/:id/approve',
    { preHandler: requirePermission(ctx, 'ai:manage') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const suggestion = await ctx.store.get('suggestions', id);
      if (!suggestion) throw notFound('제안을 찾을 수 없습니다.');
      if (suggestion.status !== 'pending') throw conflict('이미 처리된 제안입니다.');

      // 승인 시에만 실제 라우트 설정에 반영합니다.
      let applied = '반영할 자동 조치가 없습니다(확인 완료로 처리).';
      if (suggestion.routeSlug && suggestion.action.kind !== 'none') {
        const routes = await ctx.store.list('routes');
        const route = routes.find((candidate) => candidate.slug === suggestion.routeSlug);
        if (route) {
          if (suggestion.action.kind === 'route.rateLimit') {
            const current = route.rateLimitPerMinute > 0 ? route.rateLimitPerMinute : 600;
            route.rateLimitPerMinute = suggestion.action.value ?? current * 2;
            applied = `${route.slug} 분당 제한을 ${route.rateLimitPerMinute}으로 상향`;
          } else if (suggestion.action.kind === 'route.timeout' && suggestion.action.value) {
            route.timeoutMs = suggestion.action.value;
            applied = `${route.slug} 타임아웃을 ${route.timeoutMs}ms로 변경`;
          } else if (suggestion.action.kind === 'route.retry' && suggestion.action.value !== null) {
            route.retryCount = suggestion.action.value;
            applied = `${route.slug} 재시도 횟수를 ${route.retryCount}로 변경`;
          } else if (suggestion.action.kind === 'route.disable') {
            route.enabled = false;
            applied = `${route.slug} 라우트 비활성화`;
          }
          route.updatedAt = nowIso();
          await ctx.store.put('routes', route);
        }
      }
      suggestion.status = 'approved';
      suggestion.decidedBy = request.authUser?.username ?? null;
      suggestion.decidedAt = nowIso();
      suggestion.updatedAt = nowIso();
      await ctx.store.put('suggestions', suggestion);
      await audit(ctx, request, 'ai.suggestion.approve', 'suggestion', id, `제안 승인: ${suggestion.title} / ${applied}`);
      return reply.send({ suggestion, applied });
    },
  );

  app.post(
    '/api/ai/suggestions/:id/reject',
    { preHandler: requirePermission(ctx, 'ai:manage') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const suggestion = await ctx.store.get('suggestions', id);
      if (!suggestion) throw notFound('제안을 찾을 수 없습니다.');
      if (suggestion.status !== 'pending') throw conflict('이미 처리된 제안입니다.');
      suggestion.status = 'rejected';
      suggestion.decidedBy = request.authUser?.username ?? null;
      suggestion.decidedAt = nowIso();
      suggestion.updatedAt = nowIso();
      await ctx.store.put('suggestions', suggestion);
      await audit(ctx, request, 'ai.suggestion.reject', 'suggestion', id, `제안 거부: ${suggestion.title}`);
      return reply.send({ suggestion });
    },
  );
}
