export interface User { id: string; username: string; displayName?: string; roles: string[]; enabled?: boolean; mustChangePassword?: boolean; createdAt?: string; updatedAt?: string; lastLoginAt?: string; }
export interface RouteItem { id: string; slug: string; name: string; description?: string; upstreamUrl: string; upstreamPath?: string; methods: string[]; authRequired: boolean; sessionRequired: boolean; requireEncryption: boolean; rateLimitPerMinute: number; timeoutMs: number; retryCount: number; stripPrefix: boolean; enabled: boolean; tags: string[]; headers: Record<string, string>; healthPath?: string; createdAt?: string; updatedAt?: string; }
export interface ApiKeyInfo { id: string; prefix: string; createdAt?: string; lastUsedAt?: string | null; }
export interface ClientItem { id: string; name: string; appId: string; description?: string; enabled: boolean; allowedRouteSlugs: string[]; rateLimitPerMinute: number; apiKeys: ApiKeyInfo[]; hasEncryptionKey: boolean; createdAt?: string; updatedAt?: string; }
export interface LogItem { id: string; createdAt?: string; timestamp?: string; routeSlug?: string; route?: string; clientName?: string; clientId?: string; method?: string; path?: string; statusCode?: number; status?: number; durationMs?: number; transport?: string; transferType?: string; encrypted?: boolean; error?: string | null; clientApp?: string; clientAppVersion?: string; clientOs?: string; clientOsVersion?: string; clientDevice?: string; requestId?: string; [k: string]: unknown; }
export interface RoleItem { id: string; name: string; description?: string; permissions: string[]; isSystem?: boolean; createdAt?: string; }
export interface PermissionItem { code: string; description?: string; group?: string; }
export interface Suggestion { id: string; title: string; description?: string; type?: string; severity?: string; status: string; createdAt?: string; payload?: unknown; [k: string]: unknown; }
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number; }
export type Skin = "dark" | "light" | "sunset";
export type Lang = "ko" | "en";
