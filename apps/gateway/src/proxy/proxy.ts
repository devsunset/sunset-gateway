import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type AppContext, type CircuitState } from '../context.js';
import { ApiError } from '../errors.js';
import type { ClientDoc, RequestLogDoc, RouteDoc, TransferType } from '../types.js';
import { decryptAtRest, decryptBody, newId, nowIso, sha256Hex, validateUpstreamUrl } from '../util.js';

const HOP_BY_HOP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'x-api-key', 'x-session-token', 'x-sunset-encrypted',
]);
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

function headerValue(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function extractApiKey(request: FastifyRequest): string | null {
  const direct = headerValue(request, 'x-api-key');
  if (direct) return direct.trim();
  const auth = headerValue(request, 'authorization');
  if (auth?.startsWith('ApiKey ')) return auth.slice('ApiKey '.length).trim();
  return null;
}

export async function findClientByApiKey(
  ctx: AppContext,
  apiKey: string,
): Promise<ClientDoc | null> {
  const hash = sha256Hex(apiKey);
  const clients = await ctx.store.list('clients');
  for (const client of clients) {
    const key = client.apiKeys.find((candidate) => candidate.hash === hash);
    if (key) {
      key.lastUsedAt = nowIso();
      await ctx.store.put('clients', client).catch(() => undefined);
      return client;
    }
  }
  return null;
}

async function checkRateLimit(
  ctx: AppContext,
  scope: string,
  limit: number,
): Promise<void> {
  if (limit <= 0) return;
  const windowStart = Math.floor(Date.now() / 60000);
  const key = `rl:${scope}:${windowStart}`;
  let count: number;
  try {
    count = await ctx.kv.increment(key, 70);
  } catch {
    return; // 속도 제한 저장소 장애 시 가용성을 우선합니다(상태는 /ready에 노출).
  }
  if (count > limit) {
    const retryAfter = Math.max(1, 60 - Math.floor((Date.now() % 60000) / 1000));
    const error = new ApiError(429, 'RATE_LIMITED', '속도 제한을 초과했습니다. 잠시 후 다시 시도하십시오.');
    (error as ApiError & { retryAfter?: number }).retryAfter = retryAfter;
    throw error;
  }
}

function circuitFor(ctx: AppContext, slug: string): CircuitState {
  let circuit = ctx.circuits.get(slug);
  if (!circuit) {
    circuit = { failures: 0, openUntil: 0, halfOpenInFlight: false };
    ctx.circuits.set(slug, circuit);
  }
  return circuit;
}

export function circuitStateLabel(ctx: AppContext, slug: string): 'closed' | 'open' | 'half-open' {
  const circuit = ctx.circuits.get(slug);
  if (!circuit || circuit.openUntil === 0) return 'closed';
  return circuit.openUntil > Date.now() ? 'open' : 'half-open';
}

interface PreparedBody {
  body: string | Uint8Array | FormData | undefined;
  contentType: string | null;
  transferType: TransferType;
  encrypted: boolean;
}

async function prepareBody(
  ctx: AppContext,
  request: FastifyRequest,
  route: RouteDoc,
  client: ClientDoc | null,
): Promise<PreparedBody> {
  const method = request.method.toUpperCase();
  const encryptedHeader = headerValue(request, 'x-sunset-encrypted');
  const isEncrypted = encryptedHeader === 'aes-256-gcm';

  if (route.requireEncryption && !isEncrypted && method !== 'GET' && method !== 'HEAD') {
    throw new ApiError(400, 'ENCRYPTION_REQUIRED', '이 라우트는 본문 암호화가 필요합니다.');
  }

  if (request.isMultipart()) {
    const maxBytes = await ctx.settings.number('upload.maxBytes');
    const allowed = await ctx.settings.stringList('upload.allowedExtensions');
    const form = new FormData();
    let total = 0;
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const ext = part.filename.split('.').pop()?.toLowerCase() ?? '';
        if (allowed.length > 0 && !allowed.includes(ext)) {
          throw new ApiError(400, 'UPLOAD_EXTENSION_NOT_ALLOWED', `허용되지 않은 파일 확장자입니다: .${ext}`);
        }
        const chunks: Buffer[] = [];
        for await (const chunk of part.file) {
          const buffer = chunk as Buffer;
          total += buffer.length;
          if (total > maxBytes) {
            throw new ApiError(413, 'UPLOAD_TOO_LARGE', '업로드 용량 제한을 초과했습니다.');
          }
          chunks.push(buffer);
        }
        form.append(
          part.fieldname,
          new Blob([Buffer.concat(chunks)], { type: part.mimetype }),
          part.filename,
        );
      } else {
        form.append(part.fieldname, String(part.value));
      }
    }
    return { body: form, contentType: null, transferType: 'multipart', encrypted: false };
  }

  if (method === 'GET' || method === 'HEAD') {
    return { body: undefined, contentType: null, transferType: 'general', encrypted: false };
  }

  const raw = request.body;
  if (isEncrypted) {
    if (!client?.encryptionKeyEncrypted) {
      throw new ApiError(400, 'ENCRYPTION_KEY_MISSING', '클라이언트 암호화 키가 발급되지 않았습니다.');
    }
    const payload = raw as { iv?: string; tag?: string; data?: string } | null;
    if (!payload?.iv || !payload.tag || !payload.data) {
      throw new ApiError(400, 'ENCRYPTED_BODY_INVALID', '암호화 본문 형식이 올바르지 않습니다.');
    }
    try {
      const keyB64 = decryptAtRest(client.encryptionKeyEncrypted, ctx.config.jwtSecret);
      const plaintext = decryptBody(
        { iv: payload.iv, tag: payload.tag, data: payload.data },
        keyB64,
      );
      return { body: plaintext, contentType: 'application/json', transferType: 'general', encrypted: true };
    } catch {
      throw new ApiError(400, 'DECRYPTION_FAILED', '본문 복호화에 실패했습니다.');
    }
  }

  if (raw === undefined || raw === null) {
    return { body: undefined, contentType: null, transferType: 'general', encrypted: false };
  }
  if (Buffer.isBuffer(raw)) {
    return {
      body: new Uint8Array(raw),
      contentType: headerValue(request, 'content-type'),
      transferType: 'general',
      encrypted: false,
    };
  }
  if (typeof raw === 'string') {
    return { body: raw, contentType: headerValue(request, 'content-type'), transferType: 'general', encrypted: false };
  }
  return {
    body: JSON.stringify(raw),
    contentType: 'application/json',
    transferType: 'general',
    encrypted: false,
  };
}

function buildUpstreamHeaders(
  request: FastifyRequest,
  route: RouteDoc,
  client: ClientDoc | null,
  prepared: PreparedBody,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || value === undefined) continue;
    if (lower === 'authorization' && String(value).startsWith('ApiKey ')) continue;
    if (lower === 'content-type' && prepared.transferType === 'multipart') continue;
    headers.set(lower, Array.isArray(value) ? value.join(', ') : String(value));
  }
  if (prepared.contentType) headers.set('content-type', prepared.contentType);
  for (const [name, value] of Object.entries(route.headers ?? {})) {
    headers.set(name.toLowerCase(), value);
  }
  // 요청 추적 ID 전파: 수용/생성한 ID를 업스트림에도 전달합니다.
  headers.set('x-request-id', request.requestId ?? '');
  headers.set('x-sunset-route', route.slug);
  if (client) headers.set('x-sunset-client-app', client.appId);
  headers.set('x-forwarded-for', request.ip);
  headers.set('x-forwarded-proto', request.protocol);
  const host = headerValue(request, 'host');
  if (host) headers.set('x-forwarded-host', host);
  return headers;
}

async function writeRequestLog(ctx: AppContext, log: RequestLogDoc): Promise<void> {
  ctx.metrics.recordGateway(log.routeSlug, log.statusCode, log.durationMs);
  try {
    await ctx.store.put('requestLogs', log);
  } catch {
    // 로그 저장 실패가 응답을 막지 않습니다.
  }
}

function baseLog(
  request: FastifyRequest,
  slug: string,
  path: string,
  startedAt: number,
): RequestLogDoc {
  return {
    id: newId(),
    requestId: request.requestId ?? '',
    createdAt: nowIso(),
    routeId: null,
    routeSlug: slug,
    clientId: null,
    clientAppId: null,
    method: request.method.toUpperCase(),
    path,
    statusCode: 0,
    durationMs: Date.now() - startedAt,
    transferType: 'general',
    encrypted: false,
    protocol: request.protocol,
    clientApp: headerValue(request, 'x-client-app'),
    clientAppVersion: headerValue(request, 'x-client-app-version'),
    clientOs: headerValue(request, 'x-client-os'),
    clientOsVersion: headerValue(request, 'x-client-os-version'),
    clientDevice: headerValue(request, 'x-client-device'),
    ip: request.ip,
    userAgent: headerValue(request, 'user-agent'),
    error: null,
  };
}

export function registerProxy(app: FastifyInstance, ctx: AppContext): void {
  // 세션 발급: API 키 인증 후 세션 토큰 발급(Redis 또는 메모리, TTL은 설정 session.ttlMinutes)
  app.post('/gw/_session', async (request, reply) => {
    const apiKey = extractApiKey(request);
    if (!apiKey) throw new ApiError(401, 'API_KEY_REQUIRED', 'API 키가 필요합니다.');
    const client = await findClientByApiKey(ctx, apiKey);
    if (!client || !client.enabled) {
      throw new ApiError(401, 'API_KEY_INVALID', 'API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다.');
    }
    const ttlMinutes = await ctx.settings.number('session.ttlMinutes');
    const sessionToken = `sess_${randomBytes(24).toString('base64url')}`;
    const expiresAt = new Date(Date.now() + ttlMinutes * 60000).toISOString();
    await ctx.kv.set(`session:${sessionToken}`, JSON.stringify({ clientId: client.id }), ttlMinutes * 60);
    return reply.send({ sessionToken, expiresAt });
  });

  app.all('/gw/:slug/*', async (request, reply) => {
    const startedAt = Date.now();
    const params = request.params as { slug: string; '*': string };
    const slug = params.slug;
    const rest = params['*'] ? `/${params['*']}` : '';
    const log = baseLog(request, slug, `/gw/${slug}${rest}`, startedAt);

    const fail = async (error: ApiError): Promise<FastifyReply> => {
      log.statusCode = error.status;
      log.durationMs = Date.now() - startedAt;
      log.error = error.message;
      await writeRequestLog(ctx, log);
      const retryAfter = (error as ApiError & { retryAfter?: number }).retryAfter;
      if (retryAfter) reply.header('retry-after', String(retryAfter));
      reply.header('x-sunset-request-id', request.requestId ?? '');
      reply.header('x-sunset-route', slug);
      reply.header('x-sunset-duration-ms', String(log.durationMs));
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    };

    try {
      const routes = await ctx.store.list('routes');
      const route = routes.find((candidate) => candidate.slug === slug);
      if (!route) return fail(new ApiError(404, 'ROUTE_NOT_FOUND', '라우트를 찾을 수 없습니다.'));
      log.routeId = route.id;
      if (!route.enabled) return fail(new ApiError(503, 'ROUTE_DISABLED', '라우트가 비활성화되어 있습니다.'));
      if (route.methods.length > 0 && !route.methods.includes(request.method.toUpperCase())) {
        return fail(new ApiError(405, 'METHOD_NOT_ALLOWED', '허용되지 않은 메서드입니다.'));
      }

      // API 키 인증
      let client: ClientDoc | null = null;
      const apiKey = extractApiKey(request);
      if (apiKey) client = await findClientByApiKey(ctx, apiKey);
      if (route.authRequired) {
        if (!apiKey) return fail(new ApiError(401, 'API_KEY_REQUIRED', 'API 키가 필요합니다.'));
        if (!client || !client.enabled) {
          return fail(new ApiError(401, 'API_KEY_INVALID', 'API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다.'));
        }
        if (client.allowedRouteSlugs.length > 0 && !client.allowedRouteSlugs.includes(slug)) {
          return fail(new ApiError(403, 'ROUTE_NOT_ALLOWED', '이 클라이언트는 해당 라우트를 사용할 수 없습니다.'));
        }
      }
      if (client) {
        log.clientId = client.id;
        log.clientAppId = client.appId;
      }

      // 세션 검사(호출 시 만료 연장)
      if (route.sessionRequired) {
        const sessionToken = headerValue(request, 'x-session-token');
        if (!sessionToken) return fail(new ApiError(401, 'SESSION_REQUIRED', '세션 토큰이 필요합니다.'));
        const stored = await ctx.kv.get(`session:${sessionToken}`).catch(() => null);
        if (!stored) return fail(new ApiError(401, 'SESSION_INVALID', '세션이 만료되었거나 올바르지 않습니다.'));
        const session = JSON.parse(stored) as { clientId: string };
        if (client && session.clientId !== client.id) {
          return fail(new ApiError(401, 'SESSION_INVALID', '세션이 클라이언트와 일치하지 않습니다.'));
        }
        const ttlMinutes = await ctx.settings.number('session.ttlMinutes');
        await ctx.kv.set(`session:${sessionToken}`, stored, ttlMinutes * 60).catch(() => undefined);
      }

      // 속도 제한(라우트별 + 클라이언트별)
      const defaultLimit = await ctx.settings.number('gateway.defaultRateLimitPerMinute');
      await checkRateLimit(ctx, `route:${slug}`, route.rateLimitPerMinute > 0 ? route.rateLimitPerMinute : defaultLimit);
      if (client) {
        await checkRateLimit(ctx, `client:${client.id}`, client.rateLimitPerMinute > 0 ? client.rateLimitPerMinute : defaultLimit);
      }

      // 서킷 브레이커
      const threshold = await ctx.settings.number('gateway.circuitBreakerThreshold');
      const resetMs = await ctx.settings.number('gateway.circuitBreakerResetMs');
      const circuit = circuitFor(ctx, slug);
      if (circuit.openUntil > Date.now()) {
        const retryAfter = Math.max(1, Math.ceil((circuit.openUntil - Date.now()) / 1000));
        const error = new ApiError(503, 'CIRCUIT_OPEN', '업스트림 장애로 서킷 브레이커가 열려 있습니다.');
        (error as ApiError & { retryAfter?: number }).retryAfter = retryAfter;
        return fail(error);
      }
      const isHalfOpenTrial = circuit.openUntil !== 0 && circuit.openUntil <= Date.now();
      if (isHalfOpenTrial && circuit.halfOpenInFlight) {
        return fail(new ApiError(503, 'CIRCUIT_OPEN', '업스트림 복구 확인 중입니다.'));
      }
      if (isHalfOpenTrial) circuit.halfOpenInFlight = true;

      const prepared = await prepareBody(ctx, request, route, client);
      log.transferType = prepared.transferType;
      log.encrypted = prepared.encrypted;

      const allowPrivate = await ctx.settings.boolean('gateway.allowPrivateUpstream');
      let upstreamBase: URL;
      try {
        upstreamBase = validateUpstreamUrl(route.upstreamUrl, allowPrivate);
      } catch (error) {
        circuit.halfOpenInFlight = false;
        return fail(new ApiError(502, 'UPSTREAM_INVALID', (error as Error).message));
      }
      const upstreamPath = `${route.upstreamPath ?? ''}${route.stripPrefix ? rest : `/${slug}${rest}`}` || '/';
      const queryIndex = request.url.indexOf('?');
      const query = queryIndex >= 0 ? request.url.slice(queryIndex) : '';
      const target = `${upstreamBase.origin}${upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`}${query}`;
      log.protocol = upstreamBase.protocol.replace(':', '');

      const headers = buildUpstreamHeaders(request, route, client, prepared);
      const maxAttempts = IDEMPOTENT.has(request.method.toUpperCase())
        ? Math.max(0, route.retryCount) + 1
        : 1;

      let upstream: Response | null = null;
      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(100, route.timeoutMs));
        try {
          upstream = await fetch(target, {
            method: request.method.toUpperCase(),
            headers,
            body: prepared.body,
            signal: controller.signal,
            redirect: 'manual',
          });
          clearTimeout(timer);
          const retryableStatus = [502, 503, 504].includes(upstream.status);
          if (retryableStatus && attempt < maxAttempts) {
            await upstream.body?.cancel().catch(() => undefined);
            upstream = null;
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
            continue;
          }
          break;
        } catch (error) {
          clearTimeout(timer);
          lastError = error as Error;
          upstream = null;
          if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          }
        }
      }

      circuit.halfOpenInFlight = false;

      if (!upstream) {
        circuit.failures += 1;
        if (threshold > 0 && circuit.failures >= threshold) {
          circuit.openUntil = Date.now() + resetMs;
        }
        const timedOut = lastError?.name === 'AbortError';
        return fail(new ApiError(
          timedOut ? 504 : 502,
          timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
          timedOut ? '업스트림 응답 시간이 초과되었습니다.' : '업스트림에 연결할 수 없습니다.',
        ));
      }

      if (upstream.status >= 500) {
        circuit.failures += 1;
        if (threshold > 0 && circuit.failures >= threshold) {
          circuit.openUntil = Date.now() + resetMs;
        }
      } else {
        circuit.failures = 0;
        circuit.openUntil = 0;
      }

      const contentDisposition = upstream.headers.get('content-disposition');
      if (contentDisposition?.includes('attachment')) log.transferType = 'download';
      log.statusCode = upstream.status;
      log.durationMs = Date.now() - startedAt;
      if (upstream.status >= 400) log.error = `업스트림 상태 ${upstream.status}`;
      await writeRequestLog(ctx, log);

      reply.status(upstream.status);
      upstream.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower) || lower === 'content-encoding') return;
        reply.header(lower, value);
      });
      reply.header('x-sunset-request-id', request.requestId ?? '');
      reply.header('x-sunset-route', slug);
      reply.header('x-sunset-duration-ms', String(log.durationMs));

      if (!upstream.body || request.method.toUpperCase() === 'HEAD') {
        return reply.send();
      }
      return reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]));
    } catch (error) {
      if (error instanceof ApiError) return fail(error);
      return fail(new ApiError(500, 'GATEWAY_ERROR', '게이트웨이 내부 오류가 발생했습니다.'));
    }
  });
}
