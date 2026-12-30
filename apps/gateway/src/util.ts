import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const newId = () => randomUUID();

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 요청 추적 ID: 클라이언트가 보낸 x-request-id를 검증해 수용하고, 없거나 부적합하면 생성합니다. */
export function resolveRequestId(headerValue: string | string[] | undefined): string {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (raw && /^[A-Za-z0-9._-]{8,128}$/.test(raw)) return raw;
  return randomUUID();
}

// --- 저장용 암호화 (클라이언트 암호화 키를 서버 비밀값 파생 키로 보호) ---

function derivedKey(secret: string): Buffer {
  return createHash('sha256').update(`sunset-gateway:${secret}`, 'utf8').digest();
}

export function encryptAtRest(plaintextB64: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey(secret), iv);
  const data = Buffer.concat([cipher.update(Buffer.from(plaintextB64, 'utf8')), cipher.final()]);
  return Buffer.from(JSON.stringify({
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }), 'utf8').toString('base64');
}

export function decryptAtRest(stored: string, secret: string): string {
  const parsed = JSON.parse(Buffer.from(stored, 'base64').toString('utf8')) as {
    iv: string; tag: string; data: string;
  };
  const decipher = createDecipheriv('aes-256-gcm', derivedKey(secret), Buffer.from(parsed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(parsed.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** 본문 암호화(AES-256-GCM) 복호화. 클라이언트 키는 base64 32바이트입니다. */
export function decryptBody(
  body: { iv: string; tag: string; data: string },
  keyB64: string,
): string {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) throw new Error('암호화 키 길이가 올바르지 않습니다.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(body.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(body.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(body.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function encryptBody(plaintext: string, keyB64: string): { iv: string; tag: string; data: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyB64, 'base64'), iv);
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

// --- 목록 조회 공통 (검색·정렬·페이징) ---

export interface PageQuery {
  q: string;
  page: number;
  pageSize: number;
  sort: string;
  order: 'asc' | 'desc';
}

export function parsePageQuery(query: Record<string, unknown>, defaultSort = 'createdAt'): PageQuery {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize ?? 20) || 20));
  return {
    q: typeof query.q === 'string' ? query.q.trim().toLowerCase() : '',
    page,
    pageSize,
    sort: typeof query.sort === 'string' && query.sort ? query.sort : defaultSort,
    order: query.order === 'asc' ? 'asc' : 'desc',
  };
}

export function paginate<T extends Record<string, unknown>>(
  items: T[],
  query: PageQuery,
  searchFields: (keyof T)[],
): { items: T[]; total: number; page: number; pageSize: number } {
  let filtered = items;
  if (query.q) {
    filtered = items.filter((item) =>
      searchFields.some((field) => {
        const value = item[field];
        return typeof value === 'string' && value.toLowerCase().includes(query.q);
      }),
    );
  }
  const sorted = [...filtered].sort((a, b) => {
    const av = a[query.sort];
    const bv = b[query.sort];
    let cmp = 0;
    if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
    else cmp = String(av ?? '').localeCompare(String(bv ?? ''));
    return query.order === 'asc' ? cmp : -cmp;
  });
  const total = sorted.length;
  const start = (query.page - 1) * query.pageSize;
  return { items: sorted.slice(start, start + query.pageSize), total, page: query.page, pageSize: query.pageSize };
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 169 && b === 254;
}

/**
 * 업스트림 URL 검증(SSRF 주의): http/https만 허용하고 자격 증명 포함 URL을 거부합니다.
 * 사설 IP 차단은 설정 gateway.allowPrivateUpstream=false일 때만 적용합니다.
 * 기본값 허용인 이유: 게이트웨이의 본래 용도가 내부 서비스 중계이기 때문입니다.
 */
export function validateUpstreamUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('업스트림 URL 형식이 올바르지 않습니다.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('업스트림 URL은 http 또는 https만 허용합니다.');
  }
  if (url.username || url.password) {
    throw new Error('업스트림 URL에 자격 증명을 포함할 수 없습니다.');
  }
  if (!allowPrivate && isPrivateHost(url.hostname)) {
    throw new Error('사설/루프백 업스트림은 설정에서 차단되어 있습니다.');
  }
  return url;
}

// --- 커스텀 헤더 금지 목록 ---
// 라우트 커스텀 헤더로 hop-by-hop/인증/게이트웨이 내부 헤더를 덮어쓰지 못하게 합니다.
export const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'authorization', 'cookie', 'x-api-key', 'x-session-token',
  'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip',
]);

export function forbiddenCustomHeader(headers: Record<string, string>): string | null {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_CUSTOM_HEADERS.has(lower) || lower.startsWith('x-sunset-')) return lower;
  }
  return null;
}

// --- W3C traceparent ---
export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  sampled: boolean;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** 들어온 traceparent를 검증해 수용하고, 없거나 부적합하면 새 트레이스를 시작합니다. */
export function resolveTraceContext(headerValue: string | string[] | undefined): TraceContext {
  const raw = (Array.isArray(headerValue) ? headerValue[0] : headerValue)?.trim().toLowerCase();
  const match = raw ? TRACEPARENT_RE.exec(raw) : null;
  if (match && match[2] !== '0'.repeat(32) && match[3] !== '0'.repeat(16)) {
    return {
      traceId: match[2],
      spanId: randomBytes(8).toString('hex'),
      parentSpanId: match[3],
      sampled: (parseInt(match[4], 16) & 1) === 1,
    };
  }
  return {
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    parentSpanId: null,
    sampled: true,
  };
}

export function formatTraceparent(trace: TraceContext): string {
  return `00-${trace.traceId}-${trace.spanId}-${trace.sampled ? '01' : '00'}`;
}

// --- SSRF: DNS 해석 후 사설 IP 검사 ---
export function isPrivateIp(ip: string): boolean {
  const host = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '::1' || host === '::') return true;
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  const v4 = mapped ? mapped[1] : host;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || a === 127 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}

const dnsCache = new Map<string, { addresses: string[]; expiresAt: number }>();

/**
 * 업스트림 URL 검증 + (allowPrivate=false일 때) DNS 해석 결과의 사설 IP 검사.
 * 주의: 검사 시점과 실제 연결 시점 사이에 DNS가 바뀌는 rebinding(TOCTOU)까지는
 * 막지 못합니다. 완전 차단은 연결 IP 고정(커스텀 dispatcher)이 필요하며,
 * 사설 업스트림 차단이 필요한 운영 환경에서는 네트워크 정책과 병행하십시오.
 */
export async function validateUpstreamUrlResolved(raw: string, allowPrivate: boolean): Promise<URL> {
  const url = validateUpstreamUrl(raw, allowPrivate);
  if (allowPrivate) return url;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isPrivateIp(hostname)) {
    throw new Error('사설/루프백 업스트림은 설정에서 차단되어 있습니다.');
  }
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return url;
  const cached = dnsCache.get(hostname);
  let addresses: string[];
  if (cached && cached.expiresAt > Date.now()) {
    addresses = cached.addresses;
  } else {
    const { lookup } = await import('node:dns/promises');
    const results = await lookup(hostname, { all: true }).catch(() => []);
    addresses = results.map((result) => result.address);
    if (dnsCache.size > 1000) dnsCache.clear();
    dnsCache.set(hostname, { addresses, expiresAt: Date.now() + 60000 });
  }
  if (addresses.some((address) => isPrivateIp(address))) {
    throw new Error('사설/루프백으로 해석되는 업스트림은 설정에서 차단되어 있습니다.');
  }
  return url;
}
