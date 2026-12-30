// 핫패스 경량화 캐시: 설정·라우트·클라이언트 스냅샷, 응답 캐시, 요청 로그 배치 큐.
import type { Metrics } from './metrics.js';
import type { SettingsService } from './settings.js';
import type { Store } from './store/store.js';
import type { ClientDoc, RequestLogDoc, RouteDoc } from './types.js';

export interface Snapshot {
  routes: RouteDoc[];
  clients: ClientDoc[];
  settings: Record<string, unknown>;
}

/**
 * routes/clients/settings 인메모리 스냅샷(TTL 2초).
 * 관리자 쓰기 시 즉시 무효화하므로 변경은 바로 반영되고, 요청 경로는
 * 저장소 전체 list를 반복하지 않습니다.
 */
export class SnapshotCache {
  private snapshot: Snapshot | null = null;
  private expiresAt = 0;
  private loading: Promise<Snapshot> | null = null;

  constructor(
    private readonly store: Store,
    private readonly settings: SettingsService,
    private readonly ttlMs = 2000,
  ) {}

  async get(): Promise<Snapshot> {
    if (this.snapshot && this.expiresAt > Date.now()) return this.snapshot;
    if (!this.loading) {
      this.loading = (async () => {
        const [routes, clients, settings] = await Promise.all([
          this.store.list('routes'),
          this.store.list('clients'),
          this.settings.values(),
        ]);
        this.snapshot = { routes, clients, settings };
        this.expiresAt = Date.now() + this.ttlMs;
        return this.snapshot;
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  invalidate(): void {
    this.snapshot = null;
    this.expiresAt = 0;
  }
}

export function snapshotNumber(snapshot: Snapshot, key: string, fallback: number): number {
  const value = Number(snapshot.settings[key]);
  return Number.isFinite(value) ? value : fallback;
}

export function snapshotBoolean(snapshot: Snapshot, key: string): boolean {
  const value = snapshot.settings[key];
  return value === true || value === 'true';
}

export function snapshotStringList(snapshot: Snapshot, key: string): string[] {
  const raw = snapshot.settings[key];
  if (Array.isArray(raw)) return raw.map((v) => String(v).toLowerCase().replace(/^\./, ''));
  if (typeof raw === 'string') {
    return raw.split(',').map((v) => v.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
  }
  return [];
}

export interface CachedResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  expiresAt: number;
}

/** GET 응답 메모리 캐시(항목 500, 항목당 1MB, LRU). */
export class ResponseCache {
  private readonly entries = new Map<string, CachedResponse>();

  constructor(
    private readonly maxEntries = 500,
    private readonly maxBytesPerEntry = 1024 * 1024,
  ) {}

  get(key: string): CachedResponse | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedResponse): boolean {
    if (entry.body.length > this.maxBytesPerEntry) return false;
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return true;
  }

  invalidateRoute(slug: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${slug}|`)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * 요청 로그 배치 큐: 응답 경로에서 저장 완료를 기다리지 않습니다.
 * 250ms 또는 100건마다 배치 기록하고, 큐가 가득 차면 드롭하며 메트릭에 남깁니다.
 */
export class LogQueue {
  private queue: RequestLogDoc[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  dropped = 0;

  constructor(
    private readonly store: Store,
    private readonly metrics: Metrics,
    private readonly options: { maxQueue?: number; flushMs?: number; batchSize?: number } = {},
  ) {}

  enqueue(log: RequestLogDoc): void {
    this.metrics.recordGateway(log.routeSlug, log.statusCode, log.durationMs);
    const maxQueue = this.options.maxQueue ?? 10000;
    if (this.queue.length >= maxQueue) {
      this.dropped += 1;
      this.metrics.inc('log_dropped');
      return;
    }
    this.queue.push(log);
    const batchSize = this.options.batchSize ?? 100;
    if (this.queue.length >= batchSize) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.options.flushMs ?? 250);
      this.timer.unref?.();
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.flushing) {
      await this.flushing;
      if (this.queue.length > 0) return this.flush();
      return;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.flushing = (async () => {
      await Promise.all(
        batch.map((log) => this.store.put('requestLogs', log).catch(() => {
          this.dropped += 1;
          this.metrics.inc('log_dropped');
        })),
      );
    })().finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  get depth(): number {
    return this.queue.length;
  }
}
