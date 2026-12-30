import type { GatewayConfig } from './config.js';
import type { SettingsService } from './settings.js';
import type { KvStore } from './store/kv.js';
import type { Store } from './store/store.js';
import type { AuditLogDoc } from './types.js';
import { newId, nowIso } from './util.js';

export interface DependencyStatus {
  store: 'postgres' | 'memory';
  storeConfigured: boolean;
  storeFallback: boolean;
  kv: 'redis' | 'memory';
  kvConfigured: boolean;
  kvFallback: boolean;
}

export interface CircuitState {
  failures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
}

/** Prometheus 텍스트 메트릭 수집기(인메모리 카운터). */
export class Metrics {
  private readonly requests = new Map<string, number>();
  private readonly durations = new Map<string, { sum: number; count: number }>();
  readonly startedAt = Date.now();

  recordGateway(routeSlug: string, statusCode: number, durationMs: number): void {
    const key = `${routeSlug}|${statusCode}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    const bucket = this.durations.get(routeSlug) ?? { sum: 0, count: 0 };
    bucket.sum += durationMs;
    bucket.count += 1;
    this.durations.set(routeSlug, bucket);
  }

  render(extra: { circuitsOpen: number; status: DependencyStatus }): string {
    const lines: string[] = [];
    lines.push('# HELP sunset_gateway_up 게이트웨이 가동 여부');
    lines.push('# TYPE sunset_gateway_up gauge');
    lines.push('sunset_gateway_up 1');
    lines.push('# HELP sunset_gateway_uptime_seconds 가동 시간(초)');
    lines.push('# TYPE sunset_gateway_uptime_seconds gauge');
    lines.push(`sunset_gateway_uptime_seconds ${Math.floor((Date.now() - this.startedAt) / 1000)}`);
    lines.push('# HELP sunset_gateway_requests_total 게이트웨이 중계 요청 수');
    lines.push('# TYPE sunset_gateway_requests_total counter');
    for (const [key, value] of this.requests) {
      const [route, status] = key.split('|');
      lines.push(`sunset_gateway_requests_total{route="${route}",status="${status}"} ${value}`);
    }
    lines.push('# HELP sunset_gateway_request_duration_ms_sum 라우트별 소요 시간 합(ms)');
    lines.push('# TYPE sunset_gateway_request_duration_ms_sum counter');
    for (const [route, bucket] of this.durations) {
      lines.push(`sunset_gateway_request_duration_ms_sum{route="${route}"} ${bucket.sum}`);
      lines.push(`sunset_gateway_request_duration_ms_count{route="${route}"} ${bucket.count}`);
    }
    lines.push('# HELP sunset_gateway_circuit_breakers_open 열린 서킷 브레이커 수');
    lines.push('# TYPE sunset_gateway_circuit_breakers_open gauge');
    lines.push(`sunset_gateway_circuit_breakers_open ${extra.circuitsOpen}`);
    lines.push('# HELP sunset_gateway_dependency_fallback 의존성 메모리 폴백 여부(1=폴백)');
    lines.push('# TYPE sunset_gateway_dependency_fallback gauge');
    lines.push(`sunset_gateway_dependency_fallback{dependency="database"} ${extra.status.storeFallback ? 1 : 0}`);
    lines.push(`sunset_gateway_dependency_fallback{dependency="redis"} ${extra.status.kvFallback ? 1 : 0}`);
    return `${lines.join('\n')}\n`;
  }
}

export interface AppContext {
  config: GatewayConfig;
  store: Store;
  kv: KvStore;
  settings: SettingsService;
  status: DependencyStatus;
  metrics: Metrics;
  circuits: Map<string, CircuitState>;
}

export async function writeAudit(
  ctx: AppContext,
  entry: Omit<AuditLogDoc, 'id' | 'createdAt'>,
): Promise<void> {
  const doc: AuditLogDoc = { id: newId(), createdAt: nowIso(), ...entry };
  try {
    await ctx.store.put('auditLogs', doc);
  } catch {
    // 감사 로그 저장 실패가 본 작업을 막지 않습니다.
  }
}
