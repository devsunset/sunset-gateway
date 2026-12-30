// SUNSET GATEWAY 도메인 타입. 저장 문서와 API 응답의 기준 형태입니다.

export type PermissionCode =
  | 'dashboard:view'
  | 'routes:view' | 'routes:manage'
  | 'clients:view' | 'clients:manage'
  | 'logs:view'
  | 'monitoring:view'
  | 'users:view' | 'users:manage'
  | 'roles:view' | 'roles:manage'
  | 'settings:view' | 'settings:manage'
  | 'ai:view' | 'ai:manage'
  | 'playground:use';

export interface RoleDoc {
  id: string;
  name: string;
  description: string;
  permissions: PermissionCode[];
  system: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserDoc {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  roleIds: string[];
  enabled: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 라우트 본문 암호화 모드.
 * - off: TLS 전제 평문만 허용, 암호화 본문 거부(신규 라우트 기본값)
 * - optional: 평문·암호화 모두 허용
 * - required: 암호화 본문만 허용
 */
export type EncryptionMode = 'off' | 'optional' | 'required';

export interface UpstreamDoc {
  url: string;
  weight: number;
  enabled: boolean;
  lastHealthStatus?: 'unknown' | 'up' | 'down';
  lastHealthAt?: string | null;
}

export interface RouteDoc {
  id: string;
  slug: string;
  name: string;
  description: string;
  upstreamUrl: string;
  /** 다중 업스트림(가중 라운드로빈). 없으면 upstreamUrl 단일로 취급합니다. */
  upstreams?: UpstreamDoc[];
  upstreamPath: string;
  methods: string[];
  authRequired: boolean;
  sessionRequired: boolean;
  /** 구버전 호환 필드. encryptionMode가 기준이며 응답에는 둘 다 포함됩니다. */
  requireEncryption: boolean;
  encryptionMode?: EncryptionMode;
  /** GET 200 응답 캐시 TTL(초). 0이면 캐시 없음(기본값). */
  cacheTtlSeconds?: number;
  /** 텍스트/JSON 응답 gzip 압축 여부(기본 true). */
  compressResponse?: boolean;
  rateLimitPerMinute: number;
  timeoutMs: number;
  retryCount: number;
  stripPrefix: boolean;
  enabled: boolean;
  tags: string[];
  headers: Record<string, string>;
  healthPath: string;
  lastHealthStatus: 'unknown' | 'up' | 'down';
  lastHealthAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 저장 문서의 암호화 모드 정규화: 구문서는 requireEncryption true→required, false→optional. */
export function normalizeEncryptionMode(route: Pick<RouteDoc, 'encryptionMode' | 'requireEncryption'>): EncryptionMode {
  if (route.encryptionMode === 'off' || route.encryptionMode === 'optional' || route.encryptionMode === 'required') {
    return route.encryptionMode;
  }
  return route.requireEncryption ? 'required' : 'optional';
}

/** 라우트의 유효 업스트림 목록. upstreams가 없거나 비어 있으면 upstreamUrl 단일입니다. */
export function routeUpstreams(route: Pick<RouteDoc, 'upstreamUrl' | 'upstreams'>): UpstreamDoc[] {
  if (route.upstreams && route.upstreams.length > 0) {
    return route.upstreams.map((upstream) => ({
      url: upstream.url,
      weight: Math.max(1, Math.floor(upstream.weight) || 1),
      enabled: upstream.enabled !== false,
      lastHealthStatus: upstream.lastHealthStatus ?? 'unknown',
      lastHealthAt: upstream.lastHealthAt ?? null,
    }));
  }
  return [{ url: route.upstreamUrl, weight: 1, enabled: true, lastHealthStatus: 'unknown', lastHealthAt: null }];
}

export interface ApiKeyDoc {
  id: string;
  prefix: string;
  hash: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ClientDoc {
  id: string;
  name: string;
  appId: string;
  description: string;
  enabled: boolean;
  allowedRouteSlugs: string[];
  rateLimitPerMinute: number;
  apiKeys: ApiKeyDoc[];
  /** JWT_SECRET 파생 키로 AES-256-GCM 암호화된 클라이언트 암호화 키(base64 JSON). 평문 저장 금지. */
  encryptionKeyEncrypted: string | null;
  /** 암호화 키 발급 세대. 교체 시 증가하며 키 캐시 무효화 기준입니다. */
  encryptionKeyVersion?: number;
  /** 암호화 키 sha256 hex 앞 16자. 평문 키 없이 키 동일성 확인용입니다. */
  encryptionKeyFingerprint?: string | null;
  encryptionKeyIssuedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TransferType = 'general' | 'multipart' | 'download';

/** 요청 본문 암호화 방식 기록: v1(base64 JSON 봉투), v2(바이너리 프레이밍), field(필드 암호화). */
export type EncryptionVersion = 'none' | 'v1' | 'v2' | 'field';

export interface RequestLogDoc {
  id: string;
  requestId: string;
  createdAt: string;
  routeId: string | null;
  routeSlug: string;
  clientId: string | null;
  clientAppId: string | null;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  transferType: TransferType;
  encrypted: boolean;
  encryptionVersion?: EncryptionVersion;
  traceId?: string | null;
  upstreamUrl?: string | null;
  cacheHit?: boolean;
  protocol: string;
  clientApp: string | null;
  clientAppVersion: string | null;
  clientOs: string | null;
  clientOsVersion: string | null;
  clientDevice: string | null;
  ip: string;
  userAgent: string | null;
  error: string | null;
}

export interface AuditLogDoc {
  id: string;
  createdAt: string;
  actor: string;
  action: string;
  resource: string;
  resourceId: string | null;
  detail: string;
  ip: string | null;
  requestId: string | null;
  /** 해시 체인: 직전 감사 로그의 hash(최초는 'GENESIS'). 변조 탐지용입니다. */
  prevHash?: string;
  hash?: string;
}

export type SuggestionActionKind =
  | 'route.rateLimit' | 'route.timeout' | 'route.retry' | 'route.disable' | 'none';

export interface SuggestionDoc {
  id: string;
  createdAt: string;
  updatedAt: string;
  source: 'rule' | 'external';
  type: string;
  title: string;
  description: string;
  severity: 'info' | 'warning' | 'critical';
  routeSlug: string | null;
  action: { kind: SuggestionActionKind; value: number | null };
  status: 'pending' | 'approved' | 'rejected';
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface SettingsDoc {
  id: string;
  values: Record<string, unknown>;
  updatedAt: string;
}

export type CollectionName =
  | 'roles' | 'users' | 'routes' | 'clients' | 'settings'
  | 'suggestions' | 'auditLogs' | 'requestLogs';

export interface CollectionMap {
  roles: RoleDoc;
  users: UserDoc;
  routes: RouteDoc;
  clients: ClientDoc;
  settings: SettingsDoc;
  suggestions: SuggestionDoc;
  auditLogs: AuditLogDoc;
  requestLogs: RequestLogDoc;
}
