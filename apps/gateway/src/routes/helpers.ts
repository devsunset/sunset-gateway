import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type AppContext, writeAudit } from '../context.js';
import { badRequest } from '../errors.js';
import { circuitStateLabel } from '../proxy/proxy.js';
import {
  normalizeEncryptionMode, routeUpstreams, type ClientDoc, type RouteDoc,
} from '../types.js';

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw badRequest(
      `입력값이 올바르지 않습니다: ${issue ? `${issue.path.join('.')} ${issue.message}` : '검증 실패'}`,
      'VALIDATION_ERROR',
    );
  }
  return result.data;
}

export async function audit(
  ctx: AppContext,
  request: FastifyRequest,
  action: string,
  resource: string,
  resourceId: string | null,
  detail: string,
): Promise<void> {
  await writeAudit(ctx, {
    actor: request.authUser?.username ?? 'system',
    action,
    resource,
    resourceId,
    detail,
    ip: request.ip,
    requestId: request.requestId ?? null,
  });
}

/**
 * 라우트 응답 정규화: encryptionMode와 requireEncryption을 둘 다 포함하고,
 * upstreams·cacheTtlSeconds·compressResponse 기본값을 채워 반환합니다.
 */
export function publicRoute(ctx: AppContext, route: RouteDoc) {
  const encryptionMode = normalizeEncryptionMode(route);
  return {
    ...route,
    encryptionMode,
    requireEncryption: encryptionMode === 'required',
    upstreams: routeUpstreams(route),
    cacheTtlSeconds: route.cacheTtlSeconds ?? 0,
    compressResponse: route.compressResponse ?? true,
    circuitState: circuitStateLabel(ctx, route.slug),
  };
}

/** 클라이언트 응답: 키 평문·해시는 절대 포함하지 않고 지문/버전/발급일만 노출합니다. */
export function publicClient(client: ClientDoc) {
  return {
    id: client.id,
    name: client.name,
    appId: client.appId,
    description: client.description,
    enabled: client.enabled,
    allowedRouteSlugs: client.allowedRouteSlugs,
    rateLimitPerMinute: client.rateLimitPerMinute,
    apiKeys: client.apiKeys.map((key) => ({
      id: key.id,
      prefix: key.prefix,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt,
    })),
    hasEncryptionKey: Boolean(client.encryptionKeyEncrypted),
    encryptionKeyVersion: client.encryptionKeyVersion
      ?? (client.encryptionKeyEncrypted ? 1 : 0),
    encryptionKeyFingerprint: client.encryptionKeyFingerprint ?? null,
    encryptionKeyIssuedAt: client.encryptionKeyIssuedAt ?? null,
    createdAt: client.createdAt,
    updatedAt: client.updatedAt,
  };
}
