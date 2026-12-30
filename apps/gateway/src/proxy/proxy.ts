// 게이트웨이 프록시: 인증·세션·속도 제한·서킷·암호화(v1/v2/필드)·압축·캐시·
// 다중 업스트림 분산·스트리밍·WebSocket 중계를 담당합니다.
// 핫패스 원칙: 스냅샷 캐시로 조회하고, 로그·lastUsedAt는 응답을 기다리지 않습니다.
import { randomBytes } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { createGzip, gunzipSync, gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  snapshotBoolean, snapshotNumber, snapshotStringList, type Snapshot,
} from '../cache.js';
import { enqueueRequestLog, type AppContext, type CircuitState } from '../context.js';
import {
  V2_CONTENT_TYPE, decryptV2Frame, encryptV2Frame, v2Aad, v2ResponseAad,
} from '../crypto.js';
import { ApiError } from '../errors.js';
import {
  normalizeEncryptionMode, routeUpstreams,
  type ClientDoc, type EncryptionVersion, type RequestLogDoc, type RouteDoc,
  type TransferType, type UpstreamDoc,
} from '../types.js';
import {
  decryptBody, forbiddenCustomHeader, formatTraceparent, newId, nowIso,
  resolveTraceContext, sha256Hex, validateUpstreamUrlResolved, type TraceContext,
} from '../util.js';

const HOP_BY_HOP = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'x-api-key', 'x-session-token',
  'x-sunset-encrypted', 'x-sunset-encrypt-response',
  'x-sunset-content-encoding', 'x-sunset-encrypted-fields',
]);
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const TEXTUAL_CONTENT = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded)|image\/svg)/;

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

/** lastUsedAt 쓰기 스로틀: 클라이언트 키당 60초에 1회만, 응답 대기 없이 기록합니다. */
const lastUsedWriteAt = new Map<string, number>();

export function findClientByApiKey(
  ctx: AppContext,
  apiKey: string,
  clients: ClientDoc[],
): ClientDoc | null {
  const hash = sha256Hex(apiKey);
  for (const client of clients) {
    const key = client.apiKeys.find((candidate) => candidate.hash === hash);
    if (!key) continue;
    const throttleKey = `${client.id}:${key.id}`;
    const lastWrite = lastUsedWriteAt.get(throttleKey) ?? 0;
    const lastUsedMs = key.lastUsedAt ? new Date(key.lastUsedAt).getTime() : 0;
    if (Date.now() - Math.max(lastWrite, lastUsedMs) >= 60000) {
      lastUsedWriteAt.set(throttleKey, Date.now());
      key.lastUsedAt = nowIso();
      // fire-and-forget: 최신 문서를 다시 읽어 lastUsedAt만 갱신합니다.
      void ctx.store.get('clients', client.id).then(async (fresh) => {
        if (!fresh) return;
        const freshKey = fresh.apiKeys.find((candidate) => candidate.id === key.id);
        if (!freshKey) return;
        freshKey.lastUsedAt = nowIso();
        await ctx.store.put('clients', fresh);
      }).catch(() => undefined);
    }
    return client;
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

// --- 서킷 브레이커(업스트림 단위) ---

export function circuitKey(slug: string, upstreamUrl: string): string {
  return `${slug}|${upstreamUrl}`;
}

function circuitFor(ctx: AppContext, key: string): CircuitState {
  let circuit = ctx.circuits.get(key);
  if (!circuit) {
    circuit = { failures: 0, openUntil: 0, halfOpenInFlight: false };
    ctx.circuits.set(key, circuit);
  }
  return circuit;
}

export function circuitStateLabel(ctx: AppContext, slug: string): 'closed' | 'open' | 'half-open' {
  let halfOpen = false;
  for (const [key, circuit] of ctx.circuits) {
    if (!key.startsWith(`${slug}|`)) continue;
    if (circuit.openUntil > Date.now()) return 'open';
    if (circuit.openUntil !== 0) halfOpen = true;
  }
  return halfOpen ? 'half-open' : 'closed';
}

function recordCircuitFailure(
  ctx: AppContext, key: string, threshold: number, resetMs: number,
): void {
  const circuit = circuitFor(ctx, key);
  circuit.failures += 1;
  circuit.halfOpenInFlight = false;
  if (threshold > 0 && circuit.failures >= threshold) {
    circuit.openUntil = Date.now() + resetMs;
  }
  ctx.sync.markCircuitDirty(key);
}

function recordCircuitSuccess(ctx: AppContext, key: string): void {
  const circuit = circuitFor(ctx, key);
  const changed = circuit.failures !== 0 || circuit.openUntil !== 0;
  circuit.failures = 0;
  circuit.openUntil = 0;
  circuit.halfOpenInFlight = false;
  if (changed) ctx.sync.markCircuitDirty(key);
}

// --- 업스트림 선택(가중 라운드로빈 + 헬스/서킷 제외) ---

interface Candidate {
  upstream: UpstreamDoc;
  base: URL;
  key: string;
}

type Selection =
  | { candidate: Candidate }
  | { candidate: null; reason: 'circuit' | 'unhealthy' | 'invalid'; retryAfter: number; message?: string };

async function selectUpstream(
  ctx: AppContext,
  route: RouteDoc,
  allowPrivate: boolean,
): Promise<Selection> {
  const upstreams = routeUpstreams(route).filter((upstream) => upstream.enabled);
  const candidates: Candidate[] = [];
  let invalidMessage: string | undefined;
  for (const upstream of upstreams) {
    try {
      const base = await validateUpstreamUrlResolved(upstream.url, allowPrivate);
      candidates.push({ upstream, base, key: circuitKey(route.slug, upstream.url) });
    } catch (error) {
      invalidMessage = (error as Error).message;
    }
  }
  if (candidates.length === 0) {
    return {
      candidate: null,
      reason: upstreams.length === 0 ? 'unhealthy' : 'invalid',
      retryAfter: 1,
      message: invalidMessage,
    };
  }
  await Promise.all(candidates.map((candidate) => ctx.sync.pullCircuit(candidate.key)));
  const healthy = candidates.filter((candidate) => {
    const health = ctx.upstreamHealth.get(candidate.key)
      ?? candidate.upstream.lastHealthStatus;
    return health !== 'down';
  });
  if (healthy.length === 0) {
    return { candidate: null, reason: 'unhealthy', retryAfter: 5 };
  }
  const now = Date.now();
  const eligible = healthy.filter((candidate) => {
    const circuit = circuitFor(ctx, candidate.key);
    if (circuit.openUntil > now) return false;
    if (circuit.openUntil !== 0 && circuit.halfOpenInFlight) return false;
    return true;
  });
  if (eligible.length === 0) {
    const soonest = Math.min(...healthy.map((c) => circuitFor(ctx, c.key).openUntil));
    return {
      candidate: null,
      reason: 'circuit',
      retryAfter: Math.max(1, Math.ceil((soonest - now) / 1000)),
    };
  }
  // 부드러운 가중 라운드로빈(nginx 방식): 가중치 비율대로 고르게 분산합니다.
  const totalWeight = eligible.reduce((sum, c) => sum + c.upstream.weight, 0);
  let picked = eligible[0];
  let bestCurrent = -Infinity;
  for (const candidate of eligible) {
    const current = (ctx.lbCurrentWeights.get(candidate.key) ?? 0) + candidate.upstream.weight;
    ctx.lbCurrentWeights.set(candidate.key, current);
    if (current > bestCurrent) {
      bestCurrent = current;
      picked = candidate;
    }
  }
  ctx.lbCurrentWeights.set(
    picked.key,
    (ctx.lbCurrentWeights.get(picked.key) ?? 0) - totalWeight,
  );
  const circuit = circuitFor(ctx, picked.key);
  if (circuit.openUntil !== 0 && circuit.openUntil <= now) {
    circuit.halfOpenInFlight = true;
  }
  return { candidate: picked };
}

// --- 본문 준비(암호화·압축·필드·멀티파트·스트림) ---

interface PreparedBody {
  body: Buffer | Uint8Array | string | Readable | undefined;
  contentType: string | null;
  transferType: TransferType;
  encrypted: boolean;
  encryptionVersion: EncryptionVersion;
  key: Buffer | null;
  /** 스트림 본문은 재시도 시 재생할 수 없습니다. */
  replayable: boolean;
  /** 멀티파트 스트리밍 중 발생한 검증 오류(확장자·용량). */
  validationError: { error: ApiError | null };
  /** 스트림 본문의 원래 길이(알면 업스트림에 그대로 전달). */
  contentLength?: number;
}

function clientKeyOrThrow(ctx: AppContext, client: ClientDoc | null): Buffer {
  if (!client?.encryptionKeyEncrypted) {
    throw new ApiError(400, 'ENCRYPTION_KEY_MISSING', '클라이언트 암호화 키가 발급되지 않았습니다.');
  }
  try {
    const key = ctx.keyCache.resolve(client, ctx.config.jwtSecret);
    if (!key) throw new Error('키 없음');
    return key;
  } catch {
    throw new ApiError(400, 'ENCRYPTION_KEY_INVALID', '클라이언트 암호화 키를 읽을 수 없습니다.');
  }
}

function decryptFieldValue(frameB64Url: string, key: Buffer, aad: Buffer): unknown {
  const plaintext = decryptV2Frame(Buffer.from(frameB64Url, 'base64url'), key, aad);
  const text = plaintext.toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function applyFieldDecryption(
  payload: Record<string, unknown>,
  fields: string[],
  key: Buffer,
  aad: Buffer,
): void {
  for (const field of fields) {
    const segments = field.split('.').filter(Boolean);
    if (segments.length === 0) continue;
    let cursor: unknown = payload;
    for (const segment of segments.slice(0, -1)) {
      if (cursor === null || typeof cursor !== 'object') {
        throw new ApiError(400, 'ENCRYPTED_FIELD_INVALID', `암호화 필드 경로가 올바르지 않습니다: ${field}`);
      }
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    const last = segments[segments.length - 1];
    if (cursor === null || typeof cursor !== 'object') {
      throw new ApiError(400, 'ENCRYPTED_FIELD_INVALID', `암호화 필드 경로가 올바르지 않습니다: ${field}`);
    }
    const container = cursor as Record<string, unknown>;
    const value = container[last] as { $enc?: unknown } | null;
    if (!value || typeof value !== 'object' || typeof value.$enc !== 'string') {
      throw new ApiError(400, 'ENCRYPTED_FIELD_INVALID', `암호화 필드 형식이 올바르지 않습니다: ${field}`);
    }
    try {
      container[last] = decryptFieldValue(value.$enc, key, aad);
    } catch {
      throw new ApiError(400, 'DECRYPTION_FAILED', `필드 복호화에 실패했습니다: ${field}`);
    }
  }
}

async function prepareMultipart(
  request: FastifyRequest,
  snapshot: Snapshot,
): Promise<PreparedBody> {
  const maxBytes = snapshotNumber(snapshot, 'upload.maxBytes', 10 * 1024 * 1024);
  const allowed = snapshotStringList(snapshot, 'upload.allowedExtensions');
  const boundary = `----sunset${randomBytes(16).toString('hex')}`;
  const validationError: { error: ApiError | null } = { error: null };
  const iterator = request.parts()[Symbol.asyncIterator]();
  // 첫 파트는 미리 확인해 확장자 위반을 업스트림 연결 전에 400으로 거부합니다.
  const first = await iterator.next();
  const checkExtension = (filename: string): void => {
    const ext = filename.split('.').pop()?.toLowerCase() ?? '';
    if (allowed.length > 0 && !allowed.includes(ext)) {
      throw new ApiError(400, 'UPLOAD_EXTENSION_NOT_ALLOWED', `허용되지 않은 파일 확장자입니다: .${ext}`);
    }
  };
  if (!first.done && first.value.type === 'file') checkExtension(first.value.filename);

  let total = 0;
  async function* generate(): AsyncGenerator<Buffer> {
    let pending = first.done ? null : first.value;
    while (pending) {
      const part = pending;
      const nextPromise = iterator.next();
      if (part.type === 'file') {
        try {
          checkExtension(part.filename);
        } catch (error) {
          validationError.error = error as ApiError;
          throw error;
        }
        const safeName = part.filename.replace(/["\r\n]/g, '_');
        yield Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${part.fieldname}"; filename="${safeName}"\r\n`
          + `Content-Type: ${part.mimetype}\r\n\r\n`,
          'utf8',
        );
        // 파일 전체를 메모리에 올리지 않고 청크 단위로 중계하며 용량을 검사합니다.
        for await (const chunk of part.file) {
          const buffer = chunk as Buffer;
          total += buffer.length;
          if (total > maxBytes) {
            const error = new ApiError(413, 'UPLOAD_TOO_LARGE', '업로드 용량 제한을 초과했습니다.');
            validationError.error = error;
            throw error;
          }
          yield buffer;
        }
        yield Buffer.from('\r\n', 'utf8');
      } else {
        yield Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${part.fieldname}"\r\n\r\n`
          + `${String(part.value)}\r\n`,
          'utf8',
        );
      }
      const next = await nextPromise;
      pending = next.done ? null : next.value;
    }
    yield Buffer.from(`--${boundary}--\r\n`, 'utf8');
  }

  return {
    body: Readable.from(generate()),
    contentType: `multipart/form-data; boundary=${boundary}`,
    transferType: 'multipart',
    encrypted: false,
    encryptionVersion: 'none',
    key: null,
    replayable: false,
    validationError,
  };
}

async function prepareBody(
  ctx: AppContext,
  request: FastifyRequest,
  route: RouteDoc,
  client: ClientDoc | null,
  snapshot: Snapshot,
): Promise<PreparedBody> {
  const method = request.method.toUpperCase();
  const mode = normalizeEncryptionMode(route);
  const encryptedHeader = headerValue(request, 'x-sunset-encrypted');
  const fieldsHeader = headerValue(request, 'x-sunset-encrypted-fields');
  const gzipRequest = headerValue(request, 'x-sunset-content-encoding') === 'gzip';
  const fields = fieldsHeader
    ? fieldsHeader.split(',').map((field) => field.trim()).filter(Boolean)
    : [];
  let version: EncryptionVersion = 'none';
  if (encryptedHeader === 'v2') version = 'v2';
  else if (encryptedHeader === 'aes-256-gcm') version = 'v1';
  else if (encryptedHeader) {
    throw new ApiError(400, 'ENCRYPTED_BODY_INVALID', `지원하지 않는 암호화 방식입니다: ${encryptedHeader}`);
  } else if (fields.length > 0) version = 'field';

  const hasBodyMethod = method !== 'GET' && method !== 'HEAD';
  if (mode === 'off' && version !== 'none') {
    throw new ApiError(400, 'ENCRYPTION_NOT_ALLOWED', '이 라우트는 본문 암호화를 허용하지 않습니다(TLS 평문 전용).');
  }
  if (mode === 'required' && hasBodyMethod && version !== 'v1' && version !== 'v2') {
    throw new ApiError(400, 'ENCRYPTION_REQUIRED', '이 라우트는 본문 암호화가 필요합니다.');
  }

  const empty: PreparedBody = {
    body: undefined, contentType: null, transferType: 'general',
    encrypted: false, encryptionVersion: 'none', key: null,
    replayable: true, validationError: { error: null },
  };
  if (request.isMultipart()) {
    if (version !== 'none') {
      throw new ApiError(400, 'ENCRYPTED_BODY_INVALID', '멀티파트 본문은 암호화할 수 없습니다.');
    }
    return prepareMultipart(request, snapshot);
  }
  if (!hasBodyMethod) return empty;

  const raw: unknown = request.body;
  const originalContentType = headerValue(request, 'content-type');

  if (version === 'v1' || version === 'v2') {
    const key = clientKeyOrThrow(ctx, client);
    let plaintext: Buffer;
    try {
      if (version === 'v2') {
        if (!Buffer.isBuffer(raw)) {
          throw new ApiError(400, 'ENCRYPTED_BODY_INVALID', 'v2 암호화 본문은 바이너리 프레임이어야 합니다.');
        }
        plaintext = decryptV2Frame(
          raw, key, v2Aad(route.slug, client?.appId ?? ''),
        );
      } else {
        const payload = (Buffer.isBuffer(raw) || typeof raw === 'string'
          ? JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw)
          : raw) as { iv?: string; tag?: string; data?: string } | null;
        if (!payload?.iv || !payload.tag || !payload.data) {
          throw new ApiError(400, 'ENCRYPTED_BODY_INVALID', '암호화 본문 형식이 올바르지 않습니다.');
        }
        plaintext = Buffer.from(
          decryptBody(
            { iv: payload.iv, tag: payload.tag, data: payload.data },
            key.toString('base64'),
          ),
          'utf8',
        );
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'DECRYPTION_FAILED', '본문 복호화에 실패했습니다.');
    }
    // 압축 순서: compress-then-encrypt이므로 복호화 후 gunzip합니다.
    if (gzipRequest) {
      try {
        plaintext = gunzipSync(plaintext);
      } catch {
        throw new ApiError(400, 'CONTENT_ENCODING_INVALID', 'gzip 본문을 해제할 수 없습니다.');
      }
    }
    return {
      body: plaintext,
      contentType: originalContentType && !originalContentType.startsWith(V2_CONTENT_TYPE)
        ? originalContentType
        : 'application/json',
      transferType: 'general',
      encrypted: true,
      encryptionVersion: version,
      key,
      replayable: true,
      validationError: { error: null },
    };
  }

  if (version === 'field') {
    const key = clientKeyOrThrow(ctx, client);
    let payload: Record<string, unknown>;
    try {
      payload = (Buffer.isBuffer(raw) || typeof raw === 'string'
        ? JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw)
        : raw) as Record<string, unknown>;
    } catch {
      throw new ApiError(400, 'ENCRYPTED_FIELD_INVALID', '필드 암호화 본문은 JSON이어야 합니다.');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ApiError(400, 'ENCRYPTED_FIELD_INVALID', '필드 암호화 본문은 JSON 객체여야 합니다.');
    }
    applyFieldDecryption(payload, fields, key, v2Aad(route.slug, client?.appId ?? ''));
    return {
      body: Buffer.from(JSON.stringify(payload), 'utf8'),
      contentType: 'application/json',
      transferType: 'general',
      encrypted: true,
      encryptionVersion: 'field',
      key,
      replayable: true,
      validationError: { error: null },
    };
  }

  if (gzipRequest) {
    if (!Buffer.isBuffer(raw)) {
      throw new ApiError(400, 'CONTENT_ENCODING_INVALID', 'gzip 본문 형식이 올바르지 않습니다.');
    }
    try {
      return {
        body: gunzipSync(raw),
        contentType: originalContentType,
        transferType: 'general',
        encrypted: false,
        encryptionVersion: 'none',
        key: null,
        replayable: true,
        validationError: { error: null },
      };
    } catch {
      throw new ApiError(400, 'CONTENT_ENCODING_INVALID', 'gzip 본문을 해제할 수 없습니다.');
    }
  }

  if (raw === undefined || raw === null) return empty;
  if (raw instanceof Readable) {
    // 일반 본문은 버퍼링 없이 스트림으로 중계합니다.
    const declared = Number(headerValue(request, 'content-length') ?? 0);
    return {
      body: raw,
      contentLength: declared > 0 ? declared : undefined,
      contentType: originalContentType,
      transferType: 'general',
      encrypted: false,
      encryptionVersion: 'none',
      key: null,
      replayable: false,
      validationError: { error: null },
    };
  }
  if (Buffer.isBuffer(raw)) {
    return {
      body: raw, contentType: originalContentType, transferType: 'general',
      encrypted: false, encryptionVersion: 'none', key: null,
      replayable: true, validationError: { error: null },
    };
  }
  if (typeof raw === 'string') {
    return {
      body: raw, contentType: originalContentType, transferType: 'general',
      encrypted: false, encryptionVersion: 'none', key: null,
      replayable: true, validationError: { error: null },
    };
  }
  return {
    body: Buffer.from(JSON.stringify(raw), 'utf8'),
    contentType: 'application/json',
    transferType: 'general',
    encrypted: false,
    encryptionVersion: 'none',
    key: null,
    replayable: true,
    validationError: { error: null },
  };
}

function buildUpstreamHeaders(
  request: FastifyRequest,
  route: RouteDoc,
  client: ClientDoc | null,
  prepared: PreparedBody,
  trace: TraceContext,
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || value === undefined) continue;
    if (lower === 'authorization' && String(value).startsWith('ApiKey ')) continue;
    if (lower === 'content-type') continue;
    headers.set(lower, Array.isArray(value) ? value.join(', ') : String(value));
  }
  if (prepared.contentType) headers.set('content-type', prepared.contentType);
  if (prepared.contentLength) headers.set('content-length', String(prepared.contentLength));
  for (const [name, value] of Object.entries(route.headers ?? {})) {
    // 저장된 구문서에 금지 헤더가 있어도 업스트림으로 넘기지 않습니다.
    if (forbiddenCustomHeader({ [name]: value })) continue;
    headers.set(name.toLowerCase(), value);
  }
  headers.set('x-request-id', request.requestId ?? '');
  headers.set('traceparent', formatTraceparent(trace));
  headers.set('x-sunset-route', route.slug);
  if (client) headers.set('x-sunset-client-app', client.appId);
  headers.set('x-forwarded-for', request.ip);
  headers.set('x-forwarded-proto', request.protocol);
  const host = headerValue(request, 'host');
  if (host) headers.set('x-forwarded-host', host);
  return headers;
}

function baseLog(
  request: FastifyRequest,
  slug: string,
  path: string,
  trace: TraceContext,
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
    durationMs: 0,
    transferType: 'general',
    encrypted: false,
    encryptionVersion: 'none',
    traceId: trace.traceId,
    upstreamUrl: null,
    cacheHit: false,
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

async function readWebStream(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export function registerProxy(app: FastifyInstance, ctx: AppContext): void {
  // 세션 발급: API 키 인증 후 세션 토큰 발급(Redis 또는 메모리, TTL은 설정 session.ttlMinutes)
  app.post('/gw/_session', async (request, reply) => {
    const apiKey = extractApiKey(request);
    if (!apiKey) throw new ApiError(401, 'API_KEY_REQUIRED', 'API 키가 필요합니다.');
    const snapshot = await ctx.snapshot.get();
    const client = findClientByApiKey(ctx, apiKey, snapshot.clients);
    if (!client || !client.enabled) {
      throw new ApiError(401, 'API_KEY_INVALID', 'API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다.');
    }
    const ttlMinutes = snapshotNumber(snapshot, 'session.ttlMinutes', 30);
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
    const trace = resolveTraceContext(request.headers.traceparent);
    const log = baseLog(request, slug, `/gw/${slug}${rest}`, trace);
    let logged = false;
    const finishLog = (statusCode: number, error: string | null): void => {
      if (logged) return;
      logged = true;
      log.statusCode = statusCode;
      log.durationMs = Date.now() - startedAt;
      log.error = error;
      ctx.metrics.inc('encryption_requests', { version: log.encryptionVersion ?? 'none' });
      enqueueRequestLog(ctx, log);
      ctx.tracer.record({
        trace,
        name: `${log.method} /gw/${slug}`,
        startMs: startedAt,
        endMs: Date.now(),
        statusCode,
        attributes: {
          'http.request.method': log.method,
          'http.response.status_code': statusCode,
          'sunset.route': slug,
          'sunset.encryption_version': log.encryptionVersion ?? 'none',
          ...(log.clientAppId ? { 'sunset.client_app': log.clientAppId } : {}),
        },
      });
    };
    const gatewayHeaders = (): void => {
      reply.header('x-sunset-request-id', request.requestId ?? '');
      reply.header('x-sunset-route', slug);
      reply.header('x-sunset-duration-ms', String(Date.now() - startedAt));
      reply.header('traceparent', formatTraceparent(trace));
    };
    const fail = (error: ApiError): FastifyReply => {
      finishLog(error.status, error.message);
      const retryAfter = (error as ApiError & { retryAfter?: number }).retryAfter;
      if (retryAfter) reply.header('retry-after', String(retryAfter));
      gatewayHeaders();
      return reply.status(error.status).send({
        error: { code: error.code, message: error.message },
      });
    };

    try {
      const snapshot = await ctx.snapshot.get();
      const route = snapshot.routes.find((candidate) => candidate.slug === slug);
      if (!route) return fail(new ApiError(404, 'ROUTE_NOT_FOUND', '라우트를 찾을 수 없습니다.'));
      log.routeId = route.id;
      if (!route.enabled) return fail(new ApiError(503, 'ROUTE_DISABLED', '라우트가 비활성화되어 있습니다.'));
      if (route.methods.length > 0 && !route.methods.includes(request.method.toUpperCase())) {
        return fail(new ApiError(405, 'METHOD_NOT_ALLOWED', '허용되지 않은 메서드입니다.'));
      }
      const contentLength = Number(headerValue(request, 'content-length') ?? 0);
      if (!request.isMultipart() && contentLength > ctx.config.bodyLimitBytes) {
        return fail(new ApiError(413, 'BODY_TOO_LARGE', '본문 용량 제한을 초과했습니다.'));
      }

      // API 키 인증
      let client: ClientDoc | null = null;
      const apiKey = extractApiKey(request);
      if (apiKey) client = findClientByApiKey(ctx, apiKey, snapshot.clients);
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
        const ttlMinutes = snapshotNumber(snapshot, 'session.ttlMinutes', 30);
        await ctx.kv.set(`session:${sessionToken}`, stored, ttlMinutes * 60).catch(() => undefined);
      }

      // 속도 제한(라우트별 + 클라이언트별). 설정은 요청당 스냅샷 1회만 봅니다.
      const defaultLimit = snapshotNumber(snapshot, 'gateway.defaultRateLimitPerMinute', 600);
      await checkRateLimit(ctx, `route:${slug}`, route.rateLimitPerMinute > 0 ? route.rateLimitPerMinute : defaultLimit);
      if (client) {
        await checkRateLimit(ctx, `client:${client.id}`, client.rateLimitPerMinute > 0 ? client.rateLimitPerMinute : defaultLimit);
      }

      const prepared = await prepareBody(ctx, request, route, client, snapshot);
      log.transferType = prepared.transferType;
      log.encrypted = prepared.encrypted;
      log.encryptionVersion = prepared.encryptionVersion;

      const wantEncryptedResponse = headerValue(request, 'x-sunset-encrypt-response') === 'v2'
        && prepared.encryptionVersion === 'v2' && prepared.key !== null;

      // 응답 캐시 조회(GET 200만 저장, 인증 라우트는 클라이언트별로 분리)
      const method = request.method.toUpperCase();
      const queryIndex = request.url.indexOf('?');
      const query = queryIndex >= 0 ? request.url.slice(queryIndex) : '';
      const cacheTtl = Math.max(0, Math.floor(route.cacheTtlSeconds ?? 0));
      const cacheable = method === 'GET' && cacheTtl > 0 && !wantEncryptedResponse;
      const cacheKey = cacheable
        ? `${slug}|${rest}${query}${route.authRequired ? `|${client?.appId ?? ''}` : ''}`
        : null;
      if (cacheKey) {
        const hit = ctx.responseCache.get(cacheKey);
        if (hit) {
          ctx.metrics.inc('cache_requests', { result: 'hit' });
          log.cacheHit = true;
          finishLog(hit.statusCode, null);
          reply.status(hit.statusCode);
          for (const [name, value] of Object.entries(hit.headers)) reply.header(name, value);
          reply.header('x-sunset-cache', 'hit');
          gatewayHeaders();
          const hitAcceptGzip = (headerValue(request, 'accept-encoding') ?? '').includes('gzip');
          if ((route.compressResponse ?? true) && hitAcceptGzip && hit.body.length >= 1024
            && TEXTUAL_CONTENT.test(hit.headers['content-type'] ?? '')) {
            reply.header('content-encoding', 'gzip');
            reply.header('vary', 'Accept-Encoding');
            return reply.send(gzipSync(hit.body));
          }
          return reply.send(hit.body);
        }
        ctx.metrics.inc('cache_requests', { result: 'miss' });
      }

      const allowPrivate = snapshotBoolean(snapshot, 'gateway.allowPrivateUpstream');
      const threshold = snapshotNumber(snapshot, 'gateway.circuitBreakerThreshold', 5);
      const resetMs = snapshotNumber(snapshot, 'gateway.circuitBreakerResetMs', 30000);
      const upstreamPath = `${route.upstreamPath ?? ''}${route.stripPrefix ? rest : `/${slug}${rest}`}` || '/';
      const headers = buildUpstreamHeaders(request, route, client, prepared, trace);
      const maxAttempts = IDEMPOTENT.has(method) && prepared.replayable
        ? Math.max(0, route.retryCount) + 1
        : 1;
      const wantsSse = (headerValue(request, 'accept') ?? '').includes('text/event-stream');

      let upstream: Response | null = null;
      let picked: Candidate | null = null;
      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const selection = await selectUpstream(ctx, route, allowPrivate);
        if (!selection.candidate) {
          if (selection.reason === 'invalid') {
            return fail(new ApiError(502, 'UPSTREAM_INVALID', selection.message ?? '업스트림 URL이 올바르지 않습니다.'));
          }
          const error = new ApiError(
            503,
            selection.reason === 'circuit' ? 'CIRCUIT_OPEN' : 'NO_HEALTHY_UPSTREAM',
            selection.reason === 'circuit'
              ? '업스트림 장애로 서킷 브레이커가 열려 있습니다.'
              : '사용 가능한 업스트림이 없습니다(헬스체크 실패).',
          );
          (error as ApiError & { retryAfter?: number }).retryAfter = selection.retryAfter;
          return fail(error);
        }
        picked = selection.candidate;
        log.upstreamUrl = picked.upstream.url;
        log.protocol = picked.base.protocol.replace(':', '');
        const target = `${picked.base.origin}${upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`}${query}`;
        const controller = new AbortController();
        // SSE는 타임아웃으로 끊지 않습니다. 그 외에는 응답 헤더까지만 타임아웃을 겁니다.
        const timer = wantsSse
          ? null
          : setTimeout(() => controller.abort(), Math.max(100, route.timeoutMs));
        try {
          upstream = await fetch(target, {
            method,
            headers,
            body: prepared.body as NonNullable<RequestInit['body']> | undefined,
            signal: controller.signal,
            redirect: 'manual',
            ...(prepared.body instanceof Readable ? { duplex: 'half' } : {}),
          } as RequestInit);
          if (timer) clearTimeout(timer);
          const retryableStatus = [502, 503, 504].includes(upstream.status);
          if (retryableStatus && attempt < maxAttempts) {
            recordCircuitFailure(ctx, picked.key, threshold, resetMs);
            await upstream.body?.cancel().catch(() => undefined);
            upstream = null;
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
            continue;
          }
          break;
        } catch (error) {
          if (timer) clearTimeout(timer);
          lastError = error as Error;
          upstream = null;
          if (prepared.validationError.error) {
            return fail(prepared.validationError.error);
          }
          const streamError = (request as FastifyRequest & { bodyStreamError?: Error }).bodyStreamError;
          if (streamError) {
            return fail(new ApiError(413, 'BODY_TOO_LARGE', '본문 용량 제한을 초과했습니다.'));
          }
          recordCircuitFailure(ctx, picked.key, threshold, resetMs);
          if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          }
        }
      }

      if (!upstream || !picked) {
        const timedOut = lastError?.name === 'AbortError';
        return fail(new ApiError(
          timedOut ? 504 : 502,
          timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
          timedOut ? '업스트림 응답 시간이 초과되었습니다.' : '업스트림에 연결할 수 없습니다.',
        ));
      }

      if (upstream.status >= 500) {
        recordCircuitFailure(ctx, picked.key, threshold, resetMs);
      } else {
        recordCircuitSuccess(ctx, picked.key);
      }

      const contentType = upstream.headers.get('content-type') ?? '';
      const contentDisposition = upstream.headers.get('content-disposition');
      const isSse = contentType.includes('text/event-stream');
      const isDownload = contentDisposition?.includes('attachment') ?? false;
      if (isDownload) log.transferType = 'download';
      const encryptResponse = wantEncryptedResponse && !isSse && !isDownload
        && upstream.body !== null && method !== 'HEAD';
      const acceptGzip = (headerValue(request, 'accept-encoding') ?? '').includes('gzip');
      const gzipEligible = (route.compressResponse ?? true) && acceptGzip && !encryptResponse
        && !isSse && !isDownload && TEXTUAL_CONTENT.test(contentType)
        && upstream.status !== 204 && upstream.status !== 304;
      const cacheControl = upstream.headers.get('cache-control') ?? '';
      const storeCache = cacheKey !== null && upstream.status === 200
        && !upstream.headers.get('set-cookie')
        && !/no-store|private/.test(cacheControl);

      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP.has(lower) || lower === 'content-encoding') return;
        responseHeaders[lower] = value;
      });

      finishLog(
        upstream.status,
        upstream.status >= 400 ? `업스트림 상태 ${upstream.status}` : null,
      );
      reply.status(upstream.status);
      for (const [name, value] of Object.entries(responseHeaders)) {
        if ((encryptResponse || gzipEligible) && name === 'content-length') continue;
        if (encryptResponse && name === 'content-type') continue;
        reply.header(name, value);
      }
      if (cacheable) reply.header('x-sunset-cache', 'miss');
      gatewayHeaders();

      if (!upstream.body || method === 'HEAD' || upstream.status === 204 || upstream.status === 304) {
        return reply.send();
      }

      // 암호화 응답·캐시 대상만 버퍼링하고, 나머지는 스트림으로 중계합니다.
      if (encryptResponse || storeCache) {
        const body = await readWebStream(upstream.body);
        if (storeCache && cacheKey) {
          const storedHeaders = { ...responseHeaders };
          delete storedHeaders['content-length'];
          ctx.responseCache.set(cacheKey, {
            statusCode: upstream.status,
            headers: storedHeaders,
            body,
            expiresAt: Date.now() + cacheTtl * 1000,
          });
        }
        if (encryptResponse && prepared.key) {
          const frame = encryptV2Frame(
            body, prepared.key, v2ResponseAad(slug, client?.appId ?? ''),
          );
          reply.header('content-type', V2_CONTENT_TYPE);
          reply.header('x-sunset-encrypted', 'v2');
          return reply.send(frame);
        }
        if (gzipEligible && body.length >= 1024) {
          reply.header('content-encoding', 'gzip');
          reply.header('vary', 'Accept-Encoding');
          return reply.send(gzipSync(body));
        }
        return reply.send(body);
      }

      if (gzipEligible) {
        const declaredLength = Number(upstream.headers.get('content-length') ?? 0);
        if (declaredLength === 0 || declaredLength >= 1024) {
          // 1KB 이상인지 먼저 확인한 뒤 gzip 스트림으로 중계합니다(전체 버퍼링 없음).
          const reader = upstream.body.getReader();
          const headChunks: Buffer[] = [];
          let headBytes = 0;
          let exhausted = false;
          while (headBytes < 1024) {
            const { done, value } = await reader.read();
            if (done) {
              exhausted = true;
              break;
            }
            if (value) {
              headChunks.push(Buffer.from(value));
              headBytes += value.length;
            }
          }
          if (exhausted && headBytes < 1024) {
            return reply.send(Buffer.concat(headChunks));
          }
          async function* restChunks(): AsyncGenerator<Buffer> {
            for (const chunk of headChunks) yield chunk;
            if (exhausted) return;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) yield Buffer.from(value);
            }
          }
          reply.header('content-encoding', 'gzip');
          reply.header('vary', 'Accept-Encoding');
          return reply.send(Readable.from(restChunks()).pipe(createGzip()));
        }
      }

      return reply.send(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]));
    } catch (error) {
      if (error instanceof ApiError) return fail(error);
      return fail(new ApiError(500, 'GATEWAY_ERROR', '게이트웨이 내부 오류가 발생했습니다.'));
    }
  });

  registerWebSocketProxy(app, ctx);
}

// --- WebSocket upgrade 중계(/gw/:slug/*, API 키 인증, 업스트림 터널) ---

const wsTunnels = new Set<Socket>();

function registerWebSocketProxy(app: FastifyInstance, ctx: AppContext): void {
  app.server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    void handleUpgrade(ctx, req, socket, head).catch(() => socket.destroy());
  });
  // 우아한 종료 시 장시간 유지되는 WebSocket 터널은 종료 단계에서 닫습니다.
  app.addHook('preClose', async () => {
    for (const socket of wsTunnels) socket.destroy();
    wsTunnels.clear();
  });
}

async function handleUpgrade(
  ctx: AppContext,
  req: import('node:http').IncomingMessage,
  socket: Socket,
  head: Buffer,
): Promise<void> {
  const startedAt = Date.now();
  const url = new URL(req.url ?? '/', 'http://localhost');
  const match = /^\/gw\/([a-z0-9][a-z0-9-_]*)\/?(.*)$/.exec(url.pathname);
  const reject = (status: number, code: string, message: string): void => {
    const body = JSON.stringify({ error: { code, message } });
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nContent-Type: application/json\r\n`
      + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
  };
  if (!match) {
    reject(404, 'NOT_FOUND', '요청한 경로를 찾을 수 없습니다.');
    return;
  }
  const slug = match[1];
  const rest = match[2] ? `/${match[2]}` : '';
  const trace = resolveTraceContext(req.headers.traceparent);
  const snapshot = await ctx.snapshot.get();
  const route = snapshot.routes.find((candidate) => candidate.slug === slug);
  if (!route) return reject(404, 'ROUTE_NOT_FOUND', '라우트를 찾을 수 없습니다.');
  if (!route.enabled) return reject(503, 'ROUTE_DISABLED', '라우트가 비활성화되어 있습니다.');
  if (normalizeEncryptionMode(route) === 'required') {
    return reject(400, 'ENCRYPTION_REQUIRED', '암호화 필수 라우트는 WebSocket을 지원하지 않습니다.');
  }

  const apiKeyHeader = req.headers['x-api-key'];
  const authHeader = req.headers.authorization;
  const apiKey = (Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader)
    ?? (authHeader?.startsWith('ApiKey ') ? authHeader.slice('ApiKey '.length) : null)
    ?? url.searchParams.get('api_key');
  let client: ClientDoc | null = null;
  if (apiKey) client = findClientByApiKey(ctx, apiKey.trim(), snapshot.clients);
  if (route.authRequired) {
    if (!apiKey) return reject(401, 'API_KEY_REQUIRED', 'API 키가 필요합니다.');
    if (!client || !client.enabled) {
      return reject(401, 'API_KEY_INVALID', 'API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다.');
    }
    if (client.allowedRouteSlugs.length > 0 && !client.allowedRouteSlugs.includes(slug)) {
      return reject(403, 'ROUTE_NOT_ALLOWED', '이 클라이언트는 해당 라우트를 사용할 수 없습니다.');
    }
  }
  if (route.sessionRequired) {
    const sessionToken = (req.headers['x-session-token'] as string | undefined)
      ?? url.searchParams.get('session_token');
    if (!sessionToken) return reject(401, 'SESSION_REQUIRED', '세션 토큰이 필요합니다.');
    const stored = await ctx.kv.get(`session:${sessionToken}`).catch(() => null);
    if (!stored) return reject(401, 'SESSION_INVALID', '세션이 만료되었거나 올바르지 않습니다.');
  }

  const allowPrivate = snapshotBoolean(snapshot, 'gateway.allowPrivateUpstream');
  const selection = await selectUpstream(ctx, route, allowPrivate);
  if (!selection.candidate) {
    return reject(503, 'NO_HEALTHY_UPSTREAM', '사용 가능한 업스트림이 없습니다.');
  }
  const picked = selection.candidate;
  const threshold = snapshotNumber(snapshot, 'gateway.circuitBreakerThreshold', 5);
  const resetMs = snapshotNumber(snapshot, 'gateway.circuitBreakerResetMs', 30000);
  const upstreamPath = `${route.upstreamPath ?? ''}${route.stripPrefix ? rest : `/${slug}${rest}`}` || '/';
  // 인증용 쿼리 파라미터는 업스트림으로 넘기지 않습니다.
  url.searchParams.delete('api_key');
  url.searchParams.delete('session_token');
  const query = url.searchParams.toString();
  const targetPath = `${upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`}${query ? `?${query}` : ''}`;
  const isTls = picked.base.protocol === 'https:';
  const port = Number(picked.base.port) || (isTls ? 443 : 80);

  const upstreamSocket: Socket = isTls
    ? tlsConnect({ host: picked.base.hostname, port, servername: picked.base.hostname })
    : netConnect({ host: picked.base.hostname, port });
  const connectTimer = setTimeout(() => upstreamSocket.destroy(), Math.max(1000, route.timeoutMs));
  upstreamSocket.once('error', () => {
    clearTimeout(connectTimer);
    recordCircuitFailure(ctx, picked.key, threshold, resetMs);
    if (!socket.destroyed) reject(502, 'UPSTREAM_UNREACHABLE', '업스트림에 연결할 수 없습니다.');
  });
  upstreamSocket.once(isTls ? 'secureConnect' : 'connect', () => {
    clearTimeout(connectTimer);
    const lines = [`GET ${targetPath} HTTP/1.1`, `Host: ${picked.base.host}`];
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (['host', 'x-api-key', 'x-session-token'].includes(lower)) continue;
      if (lower === 'authorization' && String(value).startsWith('ApiKey ')) continue;
      if (value === undefined) continue;
      lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
    }
    lines.push(`x-sunset-route: ${slug}`);
    if (client) lines.push(`x-sunset-client-app: ${client.appId}`);
    lines.push(`traceparent: ${formatTraceparent(trace)}`);
    lines.push('', '');
    upstreamSocket.write(lines.join('\r\n'));
    if (head.length > 0) upstreamSocket.write(head);

    let statusLogged = false;
    upstreamSocket.once('data', (chunk: Buffer) => {
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(chunk.toString('latin1', 0, 64));
      const statusCode = statusMatch ? Number(statusMatch[1]) : 502;
      if (statusCode === 101) recordCircuitSuccess(ctx, picked.key);
      else if (statusCode >= 500) recordCircuitFailure(ctx, picked.key, threshold, resetMs);
      if (!statusLogged) {
        statusLogged = true;
        const log = baseLog(
          { headers: req.headers, method: 'GET', protocol: 'http', ip: socket.remoteAddress ?? '' } as FastifyRequest,
          slug, `/gw/${slug}${rest}`, trace,
        );
        log.routeId = route.id;
        log.clientId = client?.id ?? null;
        log.clientAppId = client?.appId ?? null;
        log.statusCode = statusCode;
        log.durationMs = Date.now() - startedAt;
        log.protocol = isTls ? 'wss' : 'ws';
        log.upstreamUrl = picked.upstream.url;
        enqueueRequestLog(ctx, log);
      }
      socket.write(chunk);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    wsTunnels.add(socket);
    wsTunnels.add(upstreamSocket);
    const cleanup = () => {
      wsTunnels.delete(socket);
      wsTunnels.delete(upstreamSocket);
    };
    socket.once('error', () => upstreamSocket.destroy());
    socket.once('end', () => upstreamSocket.destroy());
    socket.once('close', () => { cleanup(); upstreamSocket.destroy(); });
    upstreamSocket.once('end', () => socket.destroy());
    upstreamSocket.once('close', () => { cleanup(); socket.destroy(); });
  });
}
