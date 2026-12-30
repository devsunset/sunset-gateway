// 환경 변수 설정. 비밀값은 로그에 남기지 않습니다.

export interface GatewayConfig {
  port: number;
  host: string;
  databaseUrl: string | null;
  redisUrl: string | null;
  jwtSecret: string;
  jwtExpiresIn: string;
  jwtIssuer: string;
  jwtAudience: string;
  adminUsername: string;
  adminPassword: string | null;
  seedDemo: boolean;
  sampleServiceUrl: string;
  aiBaseUrl: string | null;
  aiApiKey: string | null;
  aiModel: string | null;
  metricsToken: string | null;
  logLevel: string;
  /**
   * CORS 허용 오리진 목록(env CORS_ORIGINS, 쉼표 구분).
   * 기본값은 빈 목록으로, 어떤 오리진도 반사하지 않습니다(콘솔 오리진을 명시해야 합니다).
   */
  corsOrigins: string[];
  /** 프록시 신뢰 여부(env TRUST_PROXY: true/false/홉 수/신뢰 IP 목록). 기본 false. */
  trustProxy: boolean | number | string[];
  /** 일반 본문 상한 바이트(env BODY_LIMIT_BYTES). 기본 10MB. */
  bodyLimitBytes: number;
  /** OTLP/HTTP 트레이스 수집 엔드포인트(env OTEL_EXPORTER_OTLP_ENDPOINT). 없으면 전송 안 함. */
  otlpEndpoint: string | null;
}

function env(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function parseTrustProxy(raw: string | null): boolean | number | string[] {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw.split(',').map((part) => part.trim()).filter(Boolean);
}

export function loadConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const bodyLimit = Number(env('BODY_LIMIT_BYTES') ?? 10 * 1024 * 1024);
  const base: GatewayConfig = {
    port: Number(env('GATEWAY_PORT') ?? env('PORT') ?? 8280),
    host: env('HOST') ?? '0.0.0.0',
    databaseUrl: env('DATABASE_URL'),
    redisUrl: env('REDIS_URL'),
    // 개발용 기본값입니다. 운영에서는 JWT_SECRET 교체가 필수이며 /ready에 경고로 노출됩니다.
    jwtSecret: env('JWT_SECRET') ?? 'sunset-gateway-dev-secret-change-me',
    jwtExpiresIn: env('JWT_EXPIRES_IN') ?? '8h',
    jwtIssuer: env('JWT_ISSUER') ?? 'sunset-gateway',
    jwtAudience: env('JWT_AUDIENCE') ?? 'sunset-gateway-console',
    adminUsername: env('ADMIN_USERNAME') ?? 'admin',
    adminPassword: env('ADMIN_PASSWORD'),
    seedDemo: (env('SEED_DEMO') ?? 'true').toLowerCase() !== 'false',
    sampleServiceUrl: env('SAMPLE_SERVICE_URL') ?? 'http://localhost:8281',
    aiBaseUrl: env('AI_BASE_URL'),
    aiApiKey: env('AI_API_KEY'),
    aiModel: env('AI_MODEL'),
    metricsToken: env('METRICS_TOKEN'),
    logLevel: env('LOG_LEVEL') ?? 'info',
    corsOrigins: (env('CORS_ORIGINS') ?? '')
      .split(',').map((part) => part.trim()).filter(Boolean),
    trustProxy: parseTrustProxy(env('TRUST_PROXY')),
    bodyLimitBytes: Number.isFinite(bodyLimit) && bodyLimit > 0 ? bodyLimit : 10 * 1024 * 1024,
    otlpEndpoint: env('OTEL_EXPORTER_OTLP_ENDPOINT'),
  };
  return { ...base, ...overrides };
}

export const DEMO_API_KEY = 'sg_demo_local_only_change_me';
/** 로컬 데모 전용 암호화 키(32바이트 ASCII). 운영 클라이언트는 관리자 API로 발급받아야 합니다. */
export const DEMO_ENCRYPTION_KEY_B64 = Buffer.from(
  '0123456789abcdef0123456789abcdef',
  'utf8',
).toString('base64');
