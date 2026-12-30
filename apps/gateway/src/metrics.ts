// Prometheus 텍스트 메트릭 수집기(인메모리 카운터).
// Redis가 있으면 카운터 증가분을 kv에 배치 반영해 인스턴스 간 합산이 가능합니다(sync.ts).

export interface DependencyStatus {
  store: 'postgres' | 'memory';
  storeConfigured: boolean;
  storeFallback: boolean;
  kv: 'redis' | 'memory';
  kvConfigured: boolean;
  kvFallback: boolean;
}

function labelText(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  const inner = entries
    .map(([name, value]) => `${name}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
    .join(',');
  return `{${inner}}`;
}

export class Metrics {
  private readonly requests = new Map<string, number>();
  private readonly durations = new Map<string, { sum: number; count: number }>();
  private readonly counters = new Map<string, number>();
  /** kv 배치 반영 대기 중인 증가분(키: metric|labelText). */
  private pendingShared = new Map<string, number>();
  readonly startedAt = Date.now();

  recordGateway(routeSlug: string, statusCode: number, durationMs: number): void {
    const key = `${routeSlug}|${statusCode}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    const bucket = this.durations.get(routeSlug) ?? { sum: 0, count: 0 };
    bucket.sum += durationMs;
    bucket.count += 1;
    this.durations.set(routeSlug, bucket);
    this.queueShared(`requests|${routeSlug}|${statusCode}`, 1);
  }

  /** 이름+라벨 카운터 증가(캐시 hit/miss, 로그 드롭, 암호화 버전 등). */
  inc(name: string, labels: Record<string, string> = {}, amount = 1): void {
    const key = `${name}${labelText(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + amount);
    this.queueShared(`${name}|${Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',')}`, amount);
  }

  counterValue(name: string, labels: Record<string, string> = {}): number {
    return this.counters.get(`${name}${labelText(labels)}`) ?? 0;
  }

  private queueShared(key: string, amount: number): void {
    this.pendingShared.set(key, (this.pendingShared.get(key) ?? 0) + amount);
  }

  /** 배치 반영용 증가분을 꺼냅니다. 반영 실패 시 restoreShared로 되돌립니다. */
  drainShared(): Map<string, number> {
    const drained = this.pendingShared;
    this.pendingShared = new Map();
    return drained;
  }

  restoreShared(drained: Map<string, number>): void {
    for (const [key, amount] of drained) this.queueShared(key, amount);
  }

  render(extra: {
    circuitsOpen: number;
    status: DependencyStatus;
    logQueueDepth?: number;
    responseCacheEntries?: number;
    keyCacheEntries?: number;
  }): string {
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
    // 이름별 카운터: sunset_gateway_<name>_total{labels}
    const byName = new Map<string, [string, number][]>();
    for (const [key, value] of this.counters) {
      const brace = key.indexOf('{');
      const name = brace >= 0 ? key.slice(0, brace) : key;
      const labels = brace >= 0 ? key.slice(brace) : '';
      const list = byName.get(name) ?? [];
      list.push([labels, value]);
      byName.set(name, list);
    }
    const help: Record<string, string> = {
      cache_requests: '응답 캐시 hit/miss 수',
      log_dropped: '로그 큐 포화로 드롭된 요청 로그 수',
      encryption_requests: '암호화 버전별 요청 수',
      key_cache: '암호화 키 캐시 hit/miss 수',
      trace_spans_dropped: '트레이스 스팬 드롭 수',
    };
    for (const [name, entries] of byName) {
      lines.push(`# HELP sunset_gateway_${name}_total ${help[name] ?? name}`);
      lines.push(`# TYPE sunset_gateway_${name}_total counter`);
      for (const [labels, value] of entries) {
        lines.push(`sunset_gateway_${name}_total${labels} ${value}`);
      }
    }
    // 카운터가 아직 없어도 핵심 지표는 0으로 노출합니다.
    for (const name of ['cache_requests', 'log_dropped', 'encryption_requests']) {
      if (!byName.has(name)) {
        lines.push(`# HELP sunset_gateway_${name}_total ${help[name]}`);
        lines.push(`# TYPE sunset_gateway_${name}_total counter`);
        lines.push(`sunset_gateway_${name}_total 0`);
      }
    }
    lines.push('# HELP sunset_gateway_circuit_breakers_open 열린 서킷 브레이커 수');
    lines.push('# TYPE sunset_gateway_circuit_breakers_open gauge');
    lines.push(`sunset_gateway_circuit_breakers_open ${extra.circuitsOpen}`);
    lines.push('# HELP sunset_gateway_log_queue_depth 로그 큐 대기 건수');
    lines.push('# TYPE sunset_gateway_log_queue_depth gauge');
    lines.push(`sunset_gateway_log_queue_depth ${extra.logQueueDepth ?? 0}`);
    lines.push('# HELP sunset_gateway_response_cache_entries 응답 캐시 항목 수');
    lines.push('# TYPE sunset_gateway_response_cache_entries gauge');
    lines.push(`sunset_gateway_response_cache_entries ${extra.responseCacheEntries ?? 0}`);
    lines.push('# HELP sunset_gateway_key_cache_entries 암호화 키 캐시 항목 수');
    lines.push('# TYPE sunset_gateway_key_cache_entries gauge');
    lines.push(`sunset_gateway_key_cache_entries ${extra.keyCacheEntries ?? 0}`);
    lines.push('# HELP sunset_gateway_dependency_fallback 의존성 메모리 폴백 여부(1=폴백)');
    lines.push('# TYPE sunset_gateway_dependency_fallback gauge');
    lines.push(`sunset_gateway_dependency_fallback{dependency="database"} ${extra.status.storeFallback ? 1 : 0}`);
    lines.push(`sunset_gateway_dependency_fallback{dependency="redis"} ${extra.status.kvFallback ? 1 : 0}`);
    return `${lines.join('\n')}\n`;
  }
}
