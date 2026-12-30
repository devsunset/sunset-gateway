import { Redis } from 'ioredis';

/** 속도 제한·세션용 키-값 저장소. Redis가 없으면 메모리 폴백을 씁니다. */
export interface KvStore {
  readonly kind: 'redis' | 'memory';
  init(): Promise<void>;
  close(): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** 고정 윈도우 카운터: 증가 후 현재 값 반환, 첫 증가 시 TTL 설정. */
  increment(key: string, ttlSeconds: number): Promise<number>;
  /** 배치 반영용 다중 증가(메트릭 공유). 증가 후 현재 값 반환. */
  incrementBy(key: string, amount: number, ttlSeconds: number): Promise<number>;
  ping(): Promise<boolean>;
}

export class MemoryKv implements KvStore {
  readonly kind = 'memory' as const;
  private readonly data = new Map<string, { value: string; expiresAt: number }>();

  async init(): Promise<void> { /* 초기화 작업 없음 */ }
  async close(): Promise<void> { this.data.clear(); }
  async ping(): Promise<boolean> { return true; }

  private alive(key: string): { value: string; expiresAt: number } | null {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return null;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    return this.alive(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.data.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    return this.incrementBy(key, 1, ttlSeconds);
  }

  async incrementBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const entry = this.alive(key);
    if (!entry) {
      this.data.set(key, { value: String(amount), expiresAt: Date.now() + ttlSeconds * 1000 });
      return amount;
    }
    const next = Number(entry.value) + amount;
    entry.value = String(next);
    return next;
  }
}

export class RedisKv implements KvStore {
  readonly kind = 'redis' as const;
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
    });
    // 연결 오류가 프로세스를 죽이지 않도록 흡수합니다. 상태는 /ready에 노출됩니다.
    this.redis.on('error', () => undefined);
  }

  async init(): Promise<void> {
    await this.redis.connect();
    await this.redis.ping();
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, value, 'EX', Math.max(1, ttlSeconds));
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    return this.incrementBy(key, 1, ttlSeconds);
  }

  async incrementBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const value = await this.redis.incrby(key, amount);
    if (value === amount) await this.redis.expire(key, ttlSeconds);
    return value;
  }
}
