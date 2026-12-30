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

export interface RouteDoc {
  id: string;
  slug: string;
  name: string;
  description: string;
  upstreamUrl: string;
  upstreamPath: string;
  methods: string[];
  authRequired: boolean;
  sessionRequired: boolean;
  requireEncryption: boolean;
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
  createdAt: string;
  updatedAt: string;
}

export type TransferType = 'general' | 'multipart' | 'download';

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
