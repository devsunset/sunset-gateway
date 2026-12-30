import { hashPassword } from './auth/auth.js';
import { SYSTEM_ROLES } from './auth/permissions.js';
import { DEMO_API_KEY, DEMO_ENCRYPTION_KEY_B64 } from './config.js';
import type { AppContext } from './context.js';
import { SETTING_DEFAULTS } from './settings.js';
import { keyFingerprint } from './crypto.js';
import { encryptAtRest, newId, nowIso, sha256Hex } from './util.js';

/** 멱등 시드: 기본 역할·설정, 최초 관리자(환경 변수), 데모 라우트·클라이언트. */
export async function seed(ctx: AppContext): Promise<void> {
  const now = nowIso();

  const existingRoles = await ctx.store.list('roles');
  const roleByName = new Map(existingRoles.map((role) => [role.name, role]));
  for (const def of SYSTEM_ROLES) {
    if (!roleByName.has(def.name)) {
      const role = {
        id: newId(), name: def.name, description: def.description,
        permissions: [...def.permissions], system: true, createdAt: now, updatedAt: now,
      };
      await ctx.store.put('roles', role);
      roleByName.set(def.name, role);
    }
  }

  const settings = await ctx.store.get('settings', 'settings');
  if (!settings) {
    await ctx.store.put('settings', { id: 'settings', values: { ...SETTING_DEFAULTS }, updatedAt: now });
  }

  if (ctx.config.adminPassword) {
    const users = await ctx.store.list('users');
    const exists = users.some((user) => user.username === ctx.config.adminUsername);
    if (!exists) {
      const superAdmin = roleByName.get('SUPER_ADMIN');
      await ctx.store.put('users', {
        id: newId(),
        username: ctx.config.adminUsername,
        displayName: '관리자',
        passwordHash: await hashPassword(ctx.config.adminPassword),
        roleIds: superAdmin ? [superAdmin.id] : [],
        enabled: true,
        mustChangePassword: true,
        lastLoginAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  if (ctx.config.seedDemo) {
    const routes = await ctx.store.list('routes');
    if (!routes.some((route) => route.slug === 'sample')) {
      await ctx.store.put('routes', {
        id: newId(),
        slug: 'sample',
        name: '샘플 서비스',
        description: '설치 직후 한 바퀴 흐름을 확인하는 샘플 업스트림',
        upstreamUrl: ctx.config.sampleServiceUrl,
        upstreamPath: '',
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        authRequired: true,
        sessionRequired: false,
        requireEncryption: false,
        // 데모는 암호화 흐름 확인용이라 optional로 둡니다(신규 라우트 기본값은 off).
        encryptionMode: 'optional',
        cacheTtlSeconds: 0,
        compressResponse: true,
        rateLimitPerMinute: 600,
        timeoutMs: 10000,
        retryCount: 1,
        stripPrefix: true,
        enabled: true,
        tags: ['demo'],
        headers: {},
        healthPath: '/health',
        lastHealthStatus: 'unknown',
        lastHealthAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    const clients = await ctx.store.list('clients');
    if (!clients.some((client) => client.appId === 'demo-web')) {
      await ctx.store.put('clients', {
        id: newId(),
        name: '데모 웹 클라이언트',
        appId: 'demo-web',
        description: '로컬 데모 전용 클라이언트(고정 데모 키 사용, 운영 금지)',
        enabled: true,
        allowedRouteSlugs: ['sample'],
        rateLimitPerMinute: 600,
        apiKeys: [{
          id: newId(),
          prefix: DEMO_API_KEY.slice(0, 12),
          hash: sha256Hex(DEMO_API_KEY),
          createdAt: now,
          lastUsedAt: null,
        }],
        encryptionKeyEncrypted: encryptAtRest(DEMO_ENCRYPTION_KEY_B64, ctx.config.jwtSecret),
        encryptionKeyVersion: 1,
        encryptionKeyFingerprint: keyFingerprint(Buffer.from(DEMO_ENCRYPTION_KEY_B64, 'base64')),
        encryptionKeyIssuedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  // 로그 보관 기간 정리(시작 시 1회)
  const retentionDays = await ctx.settings.number('log.retentionDays');
  if (retentionDays > 0) {
    const before = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    await ctx.store.pruneRequestLogs(before).catch(() => 0);
  }
}
