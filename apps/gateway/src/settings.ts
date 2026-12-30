import type { Store } from './store/store.js';
import { nowIso } from './util.js';

export const SETTING_DEFAULTS: Record<string, unknown> = {
  'gateway.defaultRateLimitPerMinute': 600,
  'gateway.circuitBreakerThreshold': 5,
  'gateway.circuitBreakerResetMs': 30000,
  // 사설 IP 업스트림 허용 여부(SSRF 정책). 내부 서비스 중계가 본래 용도라 기본 허용.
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

/** 설정은 매 요청마다 저장소에서 읽어 변경이 즉시 반영됩니다. */
export class SettingsService {
  constructor(private readonly store: Store) {}

  async values(): Promise<Record<string, unknown>> {
    const doc = await this.store.get('settings', 'settings');
    return { ...SETTING_DEFAULTS, ...doc?.values };
  }

  async update(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const current = await this.values();
    const next = { ...current, ...patch };
    await this.store.put('settings', { id: 'settings', values: next, updatedAt: nowIso() });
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
