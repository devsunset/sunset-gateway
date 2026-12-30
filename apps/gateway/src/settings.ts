import type { Store } from './store/store.js';
import { nowIso } from './util.js';

export const SETTING_DEFAULTS: Record<string, unknown> = {
  'gateway.defaultRateLimitPerMinute': 600,
  'gateway.circuitBreakerThreshold': 5,
  'gateway.circuitBreakerResetMs': 30000,
  // 사설 IP 업스트림 허용 여부(SSRF 정책). 내부 서비스 중계가 본래 용도라 기본 허용.
  // false로 두면 DNS 해석 결과의 사설 IP까지 검사합니다(util.validateUpstreamUrlResolved).
  'gateway.allowPrivateUpstream': true,
  'log.retentionDays': 30,
  'upload.maxBytes': 10 * 1024 * 1024,
  'upload.allowedExtensions': [
    'jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'txt', 'csv', 'json', 'zip', 'mp4', 'mp3',
    'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'hwp',
  ],
  'ai.enabled': true,
  'session.ttlMinutes': 30,
};

export const SETTING_KEYS = Object.keys(SETTING_DEFAULTS);

/**
 * 설정 서비스. 값은 2초 스냅샷 캐시로 읽고, 수정 시 즉시 무효화해
 * 변경이 바로 반영되면서도 요청 경로에서 저장소 조회를 반복하지 않습니다.
 */
export class SettingsService {
  private cached: Record<string, unknown> | null = null;
  private expiresAt = 0;
  /** 설정 변경 시 스냅샷 캐시 무효화 콜백(app에서 연결). */
  onInvalidate: (() => void) | null = null;

  constructor(private readonly store: Store) {}

  async values(): Promise<Record<string, unknown>> {
    if (this.cached && this.expiresAt > Date.now()) return this.cached;
    const doc = await this.store.get('settings', 'settings');
    this.cached = { ...SETTING_DEFAULTS, ...doc?.values };
    this.expiresAt = Date.now() + 2000;
    return this.cached;
  }

  invalidate(): void {
    this.cached = null;
    this.expiresAt = 0;
  }

  async update(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = await this.values();
    const next = { ...current, ...patch };
    await this.store.put('settings', { id: 'settings', values: next, updatedAt: nowIso() });
    this.cached = next;
    this.expiresAt = Date.now() + 2000;
    this.onInvalidate?.();
    return next;
  }

  async number(key: string): Promise<number> {
    const values = await this.values();
    const value = Number(values[key]);
    return Number.isFinite(value) ? value : Number(SETTING_DEFAULTS[key] ?? 0);
  }

  async boolean(key: string): Promise<boolean> {
    const values = await this.values();
    return values[key] === true || values[key] === 'true';
  }

  async stringList(key: string): Promise<string[]> {
    const values = await this.values();
    const raw = values[key];
    if (Array.isArray(raw)) return raw.map((v) => String(v).toLowerCase().replace(/^\./, ''));
    if (typeof raw === 'string') {
      return raw.split(',').map((v) => v.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    }
    return [];
  }
}
