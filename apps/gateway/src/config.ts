// 환경 변수 설정. 비밀값은 로그에 남기지 않습니다.

export interface GatewayConfig {
  port: number;
  host: string;
  databaseUrl: string | null;
  redisUrl: string | null;
  jwtSecret: string;
  jwtExpiresIn: string;
  adminUsername: string;
  adminPassword: string | null;
  seedDemo: boolean;
  sampleServiceUrl: string;
  aiBaseUrl: string | null;
  aiApiKey: string | null;
  aiModel: string | null;
  metricsToken: string | null;
  logLevel: string;
}

function env(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

export function loadConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const base: GatewayConfig = {
    port: Number(env('GATEWAY_PORT') ?? env('PORT') ?? 8280),
    host: env('HOST') ?? '0.0.0.0',
    databaseUrl: env('DATABASE_URL'),
    redisUrl: env('REDIS_URL'),
    // 개발용 기본값입니다. 운영에서는 JWT_SECRET 교체가 필수이며 /ready에 경고로 노출됩니다.
    jwtSecret: env('JWT_SECRET') ?? 'sunset-gateway-dev-secret-change-me',
    jwtExpiresIn: env('JWT_EXPIRES_IN') ?? '8h',
    adminUsername: env('ADMIN_USERNAME') ?? 'admin',
    adminPassword: env('ADMIN_PASSWORD'),
    seedDemo: (env('SEED_DEMO') ?? 'true').toLowerCase() !== 'false',
    sampleServiceUrl: env('SAMPLE_SERVICE_URL') ?? 'http://localhost:8281',
    aiBaseUrl: env('AI_BASE_URL'),
    aiApiKey: env('AI_API_KEY'),
    aiModel: env('AI_MODEL'),
    metricsToken: env('METRICS_TOKEN'),
    logLevel: env('LOG_LEVEL') ?? 'info',
  };
  return { ...base, ...overrides };
}

export const DEMO_API_KEY = 'sg_demo_local_only_change_me';
/** 로컬 데모 전용 암호화 키(32바이트 ASCII). 운영 클라이언트는 관리자 API로 발급받아야 합니다. */
export const DEMO_ENCRYPTION_KEY_B64 = Buffer.from(
  '0123456789abcdef0123456789abcdef',
  'utf8',
).toString('base64');
