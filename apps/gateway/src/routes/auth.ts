import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  hashPassword, publicUser, requirePermission, resolveAuthUser, signToken, verifyPassword,
} from '../auth/auth.js';
import type { AppContext } from '../context.js';
import { badRequest, unauthorized } from '../errors.js';
import { nowIso } from '../util.js';
import { audit, parseBody } from './helpers.js';

const loginSchema = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
});

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/auth/login', async (request, reply) => {
    const body = parseBody(loginSchema, request.body);

    // 로그인 실패 잠금: 계정+IP 기준 5분 안에 5회 실패하면 잠급니다(kv 공유).
    const limitKey = `login-fail:${body.username}:${request.ip}`;
    const failures = Number((await ctx.kv.get(limitKey).catch(() => null)) ?? 0);
    if (failures >= 5) {
      reply.header('retry-after', '300');
      return reply.status(429).send({
        error: { code: 'LOGIN_LOCKED', message: '로그인 실패가 반복되어 계정이 잠겼습니다. 5분 후 다시 시도하십시오.' },
      });
    }

    const users = await ctx.store.list('users');
    const user = users.find((candidate) => candidate.username === body.username);
    const ok = user?.enabled && (await verifyPassword(body.password, user.passwordHash));
    if (!user || !ok) {
      await ctx.kv.increment(limitKey, 300).catch(() => 0);
      await audit(ctx, request, 'auth.login.failed', 'user', user?.id ?? null, `로그인 실패: ${body.username}`);
      throw unauthorized('사용자 이름 또는 비밀번호가 올바르지 않습니다.', 'LOGIN_FAILED');
    }

    await ctx.kv.delete(limitKey).catch(() => undefined);
    user.lastLoginAt = nowIso();
    user.updatedAt = nowIso();
    await ctx.store.put('users', user);

    const authUser = await resolveAuthUser(ctx, user);
    const token = signToken(ctx, user);
    reply.setCookie('sunset_token', token, {
      httpOnly: true, sameSite: 'lax', path: '/', maxAge: 8 * 60 * 60,
    });
    request.authUser = authUser;
    await audit(ctx, request, 'auth.login', 'user', user.id, `로그인: ${user.username}`);
    return reply.send({
      token,
      user: {
        id: authUser.id,
        username: authUser.username,
        displayName: authUser.displayName,
        roles: authUser.roles,
      },
      permissions: authUser.permissions,
      mustChangePassword: authUser.mustChangePassword,
    });
  });

  app.get('/api/auth/me', { preHandler: requirePermission(ctx) }, async (request, reply) => {
    const user = await ctx.store.get('users', request.authUser?.id ?? '');
    if (!user) throw unauthorized();
    const roles = await ctx.store.list('roles');
    return reply.send({
      user: publicUser(user, roles),
      permissions: request.authUser?.permissions ?? [],
      mustChangePassword: user.mustChangePassword,
    });
  });

  app.post(
    '/api/auth/change-password',
    { preHandler: requirePermission(ctx) },
    async (request, reply) => {
      const body = parseBody(changePasswordSchema, request.body);
      const user = await ctx.store.get('users', request.authUser?.id ?? '');
      if (!user) throw unauthorized();
      if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
        throw badRequest('현재 비밀번호가 올바르지 않습니다.', 'CURRENT_PASSWORD_INVALID');
      }
      if (body.currentPassword === body.newPassword) {
        throw badRequest('새 비밀번호는 현재 비밀번호와 달라야 합니다.');
      }
      user.passwordHash = await hashPassword(body.newPassword);
      user.mustChangePassword = false;
      user.updatedAt = nowIso();
      await ctx.store.put('users', user);
      await audit(ctx, request, 'auth.change-password', 'user', user.id, '비밀번호 변경');
      return reply.send({ ok: true, mustChangePassword: false });
    },
  );

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.clearCookie('sunset_token', { path: '/' });
    return reply.send({ ok: true });
  });
}
