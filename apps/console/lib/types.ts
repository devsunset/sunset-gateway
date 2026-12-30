export interface User { id: string; username: string; displayName?: string; roles: string[]; enabled?: boolean; mustChangePassword?: boolean; createdAt?: string; updatedAt?: string; lastLoginAt?: string; }
/** 라우트 본문 암호화 정책. 기본은 off(TLS로 충분), 켜면 라우트 단위로 선택합니다. */
export type EncryptionMode = "off" | "optional" | "required";
export interface Upstream { url: string; weight: number; enabled: boolean; }
export interface RouteItem {
  id: string; slug: string; name: string; description?: string;
  upstreamUrl: string; upstreamPath?: string;
  /** 다중 업스트림(가중치 분산). 비어 있으면 upstreamUrl 단일 대상입니다. */
  upstreams?: Upstream[];
  methods: string[]; authRequired: boolean; sessionRequired: boolean;
  /** 구버전 호환 필드. encryptionMode === "required"와 같습니다. */
  requireEncryption: boolean;
  encryptionMode?: EncryptionMode;
  /** GET 응답 캐시 TTL(초). 0이면 캐시 끔. */
  cacheTtlSeconds?: number;
  /** 응답 압축(gzip 등) 사용 여부. */
  compressResponse?: boolean;
  rateLimitPerMinute: number; timeoutMs: number; retryCount: number; stripPrefix: boolean; enabled: boolean; tags: string[]; headers: Record<string, string>; healthPath?: string; createdAt?: string; updatedAt?: string;
}
export interface ApiKeyInfo { id: string; prefix: string; createdAt?: string; lastUsedAt?: string | null; }
export interface ClientItem {
  id: string; name: string; appId: string; description?: string; enabled: boolean; allowedRouteSlugs: string[]; rateLimitPerMinute: number; apiKeys: ApiKeyInfo[]; hasEncryptionKey: boolean;
  /** 현재 암호화 키의 지문(해시 앞부분 등). 평문 키는 발급 응답에서 한 번만 내려옵니다. */
  encryptionKeyFingerprint?: string | null;
  encryptionKeyVersion?: number | null;
  encryptionKeyIssuedAt?: string | null;
  createdAt?: string; updatedAt?: string;
}
export interface LogItem {
  id: string; createdAt?: string; timestamp?: string; routeSlug?: string; route?: string; clientName?: string; clientId?: string; method?: string; path?: string; statusCode?: number; status?: number; durationMs?: number; transport?: string; transferType?: string; encrypted?: boolean;
  /** 본문 암호화 버전(1=JSON 필드, 2=바이너리 프레이밍). 없을 수 있습니다. */
  encryptionVersion?: number | string | null;
  /** 응답 캐시 적중 여부. 없을 수 있습니다. */
  cacheHit?: boolean | null;
  error?: string | null; clientApp?: string; clientAppVersion?: string; clientOs?: string; clientOsVersion?: string; clientDevice?: string; requestId?: string; [k: string]: unknown;
}
export interface RoleItem { id: string; name: string; description?: string; permissions: string[]; isSystem?: boolean; system?: boolean; createdAt?: string; }
export interface PermissionItem { code: string; description?: string; group?: string; }
export interface Suggestion { id: string; title: string; description?: string; type?: string; severity?: string; status: string; createdAt?: string; payload?: unknown; [k: string]: unknown; }
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number; }
/** 관리자 백업 내보내기/가져오기 응답(서버가 주는 만큼만 표시하므로 전부 선택 필드). */
export interface AdminImportResult { imported?: Record<string, number>; counts?: Record<string, number>; message?: string; [k: string]: unknown; }
export type Skin = "dark" | "light" | "sunset";
export type Lang = "ko" | "en";
