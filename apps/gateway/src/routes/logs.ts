import type { FastifyInstance } from 'fastify';
import { requirePermission } from '../auth/auth.js';
import { flushRequestLogs, type AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import type { RequestLogDoc } from '../types.js';
import { paginate, parsePageQuery } from '../util.js';

function filterLogs(logs: RequestLogDoc[], query: Record<string, unknown>): RequestLogDoc[] {
  let result = logs;
  const str = (name: string) => (typeof query[name] === 'string' && query[name] ? String(query[name]) : null);
  const routeSlug = str('routeSlug') ?? str('route');
  if (routeSlug) result = result.filter((log) => log.routeSlug === routeSlug);
  const clientAppId = str('clientAppId') ?? str('client');
  if (clientAppId) result = result.filter((log) => log.clientAppId === clientAppId);
  const method = str('method');
  if (method) result = result.filter((log) => log.method === method.toUpperCase());
  const transferType = str('transferType');
  if (transferType) result = result.filter((log) => log.transferType === transferType);
  const status = str('statusCode') ?? str('status');
  if (status) {
    if (status.endsWith('xx')) {
      const base = Number(status[0]) * 100;
      result = result.filter((log) => log.statusCode >= base && log.statusCode < base + 100);
    } else {
      result = result.filter((log) => log.statusCode === Number(status));
    }
  }
  if (query.encrypted !== undefined) {
    const encrypted = query.encrypted === 'true';
    result = result.filter((log) => log.encrypted === encrypted);
  }
  const from = str('from');
  if (from) result = result.filter((log) => log.createdAt >= from);
  const to = str('to');
  if (to) result = result.filter((log) => log.createdAt <= to);
  const requestId = str('requestId');
  if (requestId) result = result.filter((log) => log.requestId === requestId);
  return result;
}

function breakdown(logs: RequestLogDoc[], key: (log: RequestLogDoc) => string) {
  const map = new Map<string, { key: string; count: number; errors: number; totalDuration: number }>();
  for (const log of logs) {
    const name = key(log);
    const entry = map.get(name) ?? { key: name, count: 0, errors: 0, totalDuration: 0 };
    entry.count += 1;
    if (log.statusCode >= 400) entry.errors += 1;
    entry.totalDuration += log.durationMs;
    map.set(name, entry);
  }
  return [...map.values()]
    .map((entry) => ({
      key: entry.key,
      count: entry.count,
      errors: entry.errors,
      avgDurationMs: entry.count ? Math.round(entry.totalDuration / entry.count) : 0,
    }))
    .sort((a, b) => b.count - a.count);
}

export function registerLogRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/logs', { preHandler: requirePermission(ctx, 'logs:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    await flushRequestLogs(ctx);
    const logs = filterLogs(await ctx.store.list('requestLogs'), query);
    const page = paginate(
      logs as unknown as Record<string, unknown>[],
      parsePageQuery(query, 'createdAt'),
      ['routeSlug', 'clientAppId', 'path', 'requestId', 'clientOs', 'clientApp', 'error'],
    );
    return reply.send(page);
  });


  // 로그 내보내기: format=csv|json, 목록과 같은 필터를 적용합니다.
  app.get('/api/logs/export', { preHandler: requirePermission(ctx, 'logs:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const format = typeof query.format === 'string' ? query.format.toLowerCase() : 'json';
    if (format !== 'csv' && format !== 'json') {
      throw badRequest('format은 csv 또는 json이어야 합니다.', 'VALIDATION_ERROR');
    }
    await flushRequestLogs(ctx);
    const logs = filterLogs(await ctx.store.list('requestLogs'), query)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10000);
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="sunset-logs-${stamp}.json"`)
        .send({ exportedAt: new Date().toISOString(), total: logs.length, items: logs });
    }
    const columns = [
      'createdAt', 'requestId', 'routeSlug', 'clientAppId', 'method', 'path',
      'statusCode', 'durationMs', 'transferType', 'encrypted', 'encryptionVersion',
      'protocol', 'ip', 'error',
    ] as const;
    const escape = (value: unknown): string => {
      const text = value === null || value === undefined ? '' : String(value);
      return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const csv = [
      columns.join(','),
      ...logs.map((log) => columns.map((column) => escape(log[column])).join(',')),
    ].join('\n');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="sunset-logs-${stamp}.csv"`)
      .send(csv);
  });

  app.get('/api/logs/:id', { preHandler: requirePermission(ctx, 'logs:view') }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const log = await ctx.store.get('requestLogs', id);
    if (!log) throw notFound('로그를 찾을 수 없습니다.');
    return reply.send(log);
  });

  app.get('/api/audit-logs', { preHandler: requirePermission(ctx, 'logs:view') }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    let logs = await ctx.store.list('auditLogs');
    if (typeof query.action === 'string' && query.action) {
      logs = logs.filter((log) => log.action === query.action);
    }
    if (typeof query.actor === 'string' && query.actor) {
      logs = logs.filter((log) => log.actor === query.actor);
    }
    if (typeof query.resource === 'string' && query.resource) {
      logs = logs.filter((log) => log.resource === query.resource);
    }
    const page = paginate(
      logs as unknown as Record<string, unknown>[],
      parsePageQuery(query, 'createdAt'),
      ['actor', 'action', 'resource', 'detail', 'requestId'],
    );
    return reply.send(page);
  });

  app.get(
    '/api/monitoring/timeseries',
    { preHandler: requirePermission(ctx, 'monitoring:view') },
    async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const hours = Math.min(24 * 30, Math.max(1, Number(query.hours ?? 24) || 24));
      const bucketMs = hours <= 48 ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
      const now = Date.now();
      const start = Math.floor((now - hours * 60 * 60 * 1000) / bucketMs) * bucketMs;
      await flushRequestLogs(ctx);
      const logs = (await ctx.store.list('requestLogs')).filter(
        (log) => new Date(log.createdAt).getTime() >= start,
      );
      const buckets = new Map<number, { count: number; errors: number; totalDuration: number }>();
      for (let t = start; t <= now; t += bucketMs) {
        buckets.set(t, { count: 0, errors: 0, totalDuration: 0 });
      }
      for (const log of logs) {
        const bucketTime = Math.floor(new Date(log.createdAt).getTime() / bucketMs) * bucketMs;
        const bucket = buckets.get(bucketTime);
        if (!bucket) continue;
        bucket.count += 1;
        if (log.statusCode >= 400) bucket.errors += 1;
        bucket.totalDuration += log.durationMs;
      }
      return reply.send({
        hours,
        items: [...buckets.entries()].map(([time, bucket]) => ({
          timestamp: new Date(time).toISOString(),
          count: bucket.count,
          errors: bucket.errors,
          avgDurationMs: bucket.count ? Math.round(bucket.totalDuration / bucket.count) : 0,
        })),
      });
    },
  );

  app.get(
    '/api/monitoring/breakdowns',
    { preHandler: requirePermission(ctx, 'monitoring:view') },
    async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const hours = Math.min(24 * 30, Math.max(1, Number(query.hours ?? 24) || 24));
      const since = Date.now() - hours * 60 * 60 * 1000;
      await flushRequestLogs(ctx);
      const logs = (await ctx.store.list('requestLogs')).filter(
        (log) => new Date(log.createdAt).getTime() >= since,
      );
      return reply.send({
        hours,
        total: logs.length,
        byOs: breakdown(logs, (log) => log.clientOs ?? '(알 수 없음)'),
        byAppVersion: breakdown(logs, (log) => log.clientAppVersion ?? '(알 수 없음)'),
        byOsVersion: breakdown(logs, (log) => log.clientOsVersion ?? '(알 수 없음)'),
        byTransferType: breakdown(logs, (log) => log.transferType),
        byEncryption: breakdown(logs, (log) => (log.encrypted ? 'encrypted' : 'plain')),
        byEncryptionVersion: breakdown(logs, (log) => log.encryptionVersion ?? (log.encrypted ? 'v1' : 'none')),
        byStatusCode: breakdown(logs, (log) => String(log.statusCode)),
        byProtocol: breakdown(logs, (log) => log.protocol),
        byRoute: breakdown(logs, (log) => log.routeSlug),
        byClient: breakdown(logs, (log) => log.clientAppId ?? '(익명)'),
        byMethod: breakdown(logs, (log) => log.method),
      });
    },
  );
}
