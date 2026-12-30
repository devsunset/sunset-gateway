import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import type { AppContext } from '../context.js';
import { forbidden, unauthorized } from '../errors.js';
import type { PermissionCode, RoleDoc, UserDoc } from '../types.js';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  roles: string[];
  roleIds: string[];
  permissions: PermissionCode[];
  mustChangePassword: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
    requestId?: string;
    bodyStreamError?: Error;
  }
}

export const hashPassword = (password: string) => bcrypt.hash(password, 12);
export const verifyPassword = (password: string, hash: string) => bcrypt.compare(password, hash);

export function signToken(ctx: AppContext, user: UserDoc): string {
  return jwt.sign(
    { sub: user.id, username: user.username },
    ctx.config.jwtSecret,
    {
      expiresIn: ctx.config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
      issuer: ctx.config.jwtIssuer,
      audience: ctx.config.jwtAudience,
      algorithm: 'HS256',
    },
  );
}

export async function resolveAuthUser(ctx: AppContext, user: UserDoc): Promise<AuthUser> {
  const roles = await ctx.store.list('roles');
  const mine = roles.filter((role) => user.roleIds.includes(role.id));
  const permissions = [...new Set(mine.flatMap((role) => role.permissions))];
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    roles: mine.map((role) => role.name),
    roleIds: [...user.roleIds],
    permissions,
    mustChangePassword: user.mustChangePassword,
  };
}

export function publicUser(user: UserDoc, roles: RoleDoc[]) {
  const mine = roles.filter((role) => user.roleIds.includes(role.id));
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    roles: mine.map((role) => role.name),
    roleIds: [...user.roleIds],
    enabled: user.enabled,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function extractToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice('Bearer '.length).trim();
  const cookie = (request as FastifyRequest & { cookies?: Record<string, string> }).cookies;
  return cookie?.sunset_token ?? null;
}

/**
 * 관리자 API 인증 + RBAC 가드.
 * mustChangePassword 사용자는 me/change-password 외 모든 관리자 API가 막힙니다.
 */
export function requirePermission(ctx: AppContext, permission?: PermissionCode) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = extractToken(request);
    if (!token) throw unauthorized();
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, ctx.config.jwtSecret, {
        issuer: ctx.config.jwtIssuer,
        audience: ctx.config.jwtAudience,
        algorithms: ['HS256'],
      }) as jwt.JwtPayload;
    } catch {
      throw unauthorized('토큰이 만료되었거나 올바르지 않습니다.', 'TOKEN_INVALID');
    }
    const user = await ctx.store.get('users', String(payload.sub ?? ''));
    if (!user || !user.enabled) throw unauthorized('사용자를 찾을 수 없거나 비활성화되었습니다.');
    const authUser = await resolveAuthUser(ctx, user);
    request.authUser = authUser;

    const path = request.url.split('?')[0];
    const passwordChangeAllowed = path === '/api/auth/me' || path === '/api/auth/change-password';
    if (authUser.mustChangePassword && !passwordChangeAllowed) {
      throw forbidden('첫 로그인 비밀번호 변경이 필요합니다.', 'PASSWORD_CHANGE_REQUIRED');
    }
    if (permission && !authUser.permissions.includes(permission)) {
      throw forbidden(`필요한 권한이 없습니다: ${permission}`);
    }
  };
}
