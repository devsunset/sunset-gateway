// 서킷 브레이커·메트릭 카운터의 Redis(kv) 공유.
// Redis가 있으면 상태 변경을 배치로 kv에 반영하고, 다른 인스턴스가 연 서킷도
// 짧은 주기로 읽어와 반영합니다. Redis가 없으면 메모리 상태만 씁니다.
import type { Metrics } from './metrics.js';
import type { KvStore } from './store/kv.js';

export interface CircuitState {
  failures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
}

const CIRCUIT_TTL_SECONDS = 3600;
const METRIC_TTL_SECONDS = 7 * 24 * 3600;
const FLUSH_MS = 2000;
const PULL_INTERVAL_MS = 1000;

export class SharedStateSync {
  private readonly dirtyCircuits = new Set<string>();
  private readonly lastPullAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly kv: KvStore,
    private readonly metrics: Metrics,
    private readonly circuits: Map<string, CircuitState>,
    /** 테스트에서 메모리 kv로도 공유 경로를 검증할 수 있게 강제 활성화합니다. */
    private readonly forceEnabled = false,
  ) {}

  get enabled(): boolean {
    return this.forceEnabled || this.kv.kind === 'redis';
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, FLUSH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 서킷 상태 변경 표시(즉시 쓰지 않고 배치 반영). */
  markCircuitDirty(key: string): void {
    if (this.enabled) this.dirtyCircuits.add(key);
  }

  /**
   * 다른 인스턴스가 kv에 반영한 서킷 상태를 읽어옵니다(키당 1초에 1회).
   * 로컬이 더 최근에 연 서킷(openUntil이 더 큼)은 덮어쓰지 않습니다.
   */
  async pullCircuit(key: string): Promise<void> {
    if (!this.enabled) return;
    const now = Date.now();
    if (now - (this.lastPullAt.get(key) ?? 0) < PULL_INTERVAL_MS) return;
    this.lastPullAt.set(key, now);
    try {
      const raw = await this.kv.get(`circuit:${key}`);
      if (!raw) return;
      const remote = JSON.parse(raw) as { failures?: number; openUntil?: number };
      const local = this.circuits.get(key) ?? { failures: 0, openUntil: 0, halfOpenInFlight: false };
      if ((remote.openUntil ?? 0) > local.openUntil) {
        local.openUntil = remote.openUntil ?? 0;
        local.failures = Math.max(local.failures, remote.failures ?? 0);
        this.circuits.set(key, local);
      }
    } catch {
      // kv 장애 시 로컬 상태로 계속 동작합니다(/ready에 노출).
    }
  }

  async flush(): Promise<void> {
    if (!this.enabled) return;
    const dirty = [...this.dirtyCircuits];
    this.dirtyCircuits.clear();
    await Promise.all(dirty.map(async (key) => {
      const circuit = this.circuits.get(key);
      if (!circuit) return;
      await this.kv.set(
        `circuit:${key}`,
        JSON.stringify({ failures: circuit.failures, openUntil: circuit.openUntil }),
        CIRCUIT_TTL_SECONDS,
      ).catch(() => undefined);
    }));
    const deltas = this.metrics.drainShared();
    if (deltas.size === 0) return;
    try {
      await Promise.all([...deltas.entries()].map(([key, amount]) =>
        this.kv.incrementBy(`metrics:${key}`, amount, METRIC_TTL_SECONDS)));
    } catch {
      this.metrics.restoreShared(deltas);
    }
  }
}
