import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type AppContext, writeAudit } from '../context.js';
import { badRequest } from '../errors.js';
import { circuitStateLabel } from '../proxy/proxy.js';
import type { ClientDoc, RouteDoc } from '../types.js';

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

export function publicRoute(ctx: AppContext, route: RouteDoc) {
  return { ...route, circuitState: circuitStateLabel(ctx, route.slug) };
}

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
    createdAt: client.createdAt,
    updatedAt: client.updatedAt,
  };
}
