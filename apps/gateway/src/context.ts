// 앱 컨텍스트: 저장소·kv·설정·메트릭·캐시·동기화를 한곳에서 공유합니다.
import { LogQueue, ResponseCache, SnapshotCache } from './cache.js';
import type { GatewayConfig } from './config.js';
import { KeyCache } from './crypto.js';
import { Metrics, type DependencyStatus } from './metrics.js';
import type { SettingsService } from './settings.js';
import type { KvStore } from './store/kv.js';
import type { Store } from './store/store.js';
import { SharedStateSync, type CircuitState } from './sync.js';
import { Tracer } from './tracing.js';
import type { AuditLogDoc, RequestLogDoc } from './types.js';
import { newId, nowIso, sha256Hex } from './util.js';

export { Metrics, type DependencyStatus } from './metrics.js';
export type { CircuitState } from './sync.js';

export interface AppContext {
  config: GatewayConfig;
  store: Store;
  kv: KvStore;
  settings: SettingsService;
  status: DependencyStatus;
  metrics: Metrics;
  /** 서킷 상태(키: slug|upstreamUrl, 업스트림 단위). */
  circuits: Map<string, CircuitState>;
  /** 업스트림 헬스 상태(키: slug|upstreamUrl). 헬스체크 결과로 갱신됩니다. */
  upstreamHealth: Map<string, 'up' | 'down'>;
  /** 가중 라운드로빈 현재 가중치(키: slug|upstreamUrl). */
  lbCurrentWeights: Map<string, number>;
  snapshot: SnapshotCache;
  keyCache: KeyCache;
  responseCache: ResponseCache;
  logQueue: LogQueue;
  sync: SharedStateSync;
  tracer: Tracer;
  /** 진행 중 요청 수(우아한 종료 판단용). */
  inFlight: number;
  auditChain: { lastHash: string | null; tail: Promise<void> };
}

export function createContext(parts: {
  config: GatewayConfig;
  store: Store;
  kv: KvStore;
  settings: SettingsService;
  status: DependencyStatus;
}): AppContext {
  const metrics = new Metrics();
  const circuits = new Map<string, CircuitState>();
  const snapshot = new SnapshotCache(parts.store, parts.settings);
  parts.settings.onInvalidate = () => snapshot.invalidate();
  return {
    ...parts,
    metrics,
    circuits,
    upstreamHealth: new Map(),
    lbCurrentWeights: new Map(),
    snapshot,
    keyCache: new KeyCache(),
    responseCache: new ResponseCache(),
    logQueue: new LogQueue(parts.store, metrics),
    sync: new SharedStateSync(parts.kv, metrics, circuits),
    tracer: new Tracer(parts.config.otlpEndpoint, metrics),
    inFlight: 0,
    auditChain: { lastHash: null, tail: Promise.resolve() },
  };
}

/** 관리자 쓰기 후 스냅샷 즉시 무효화(라우트 변경 시 응답 캐시도 함께 비웁니다). */
export function invalidateSnapshot(ctx: AppContext, routeSlug?: string): void {
  ctx.snapshot.invalidate();
  if (routeSlug) ctx.responseCache.invalidateRoute(routeSlug);
}

/** 요청 로그를 큐에 넣습니다. 응답은 저장 완료를 기다리지 않습니다. */
export function enqueueRequestLog(ctx: AppContext, log: RequestLogDoc): void {
  ctx.logQueue.enqueue(log);
}

/** 로그 조회·내보내기 전 큐를 비워 최신 로그가 보이게 합니다. */
export async function flushRequestLogs(ctx: AppContext): Promise<void> {
  await ctx.logQueue.flush();
}

const AUDIT_GENESIS = 'GENESIS';

function auditHash(prevHash: string, doc: Omit<AuditLogDoc, 'prevHash' | 'hash'>): string {
  return sha256Hex([
    prevHash, doc.id, doc.createdAt, doc.actor, doc.action,
    doc.resource, doc.resourceId ?? '', doc.detail, doc.ip ?? '', doc.requestId ?? '',
  ].join('|'));
}

/**
 * 감사 로그 기록(해시 체인). 직전 로그의 hash를 prevHash로 연결해
 * 중간 로그 삭제·변조를 탐지할 수 있게 합니다. 체인 순서를 지키기 위해 직렬화합니다.
 * 주의: 다중 인스턴스에서는 인스턴스별 체인이 갈라질 수 있어, 완전한 전역 체인은
 * 단일 writer 또는 DB 시퀀스가 필요합니다.
 */
export async function writeAudit(
  ctx: AppContext,
  entry: Omit<AuditLogDoc, 'id' | 'createdAt' | 'prevHash' | 'hash'>,
): Promise<void> {
  const task = ctx.auditChain.tail.then(async () => {
    if (ctx.auditChain.lastHash === null) {
      const existing = await ctx.store.list('auditLogs').catch(() => [] as AuditLogDoc[]);
      const withHash = existing
        .filter((doc) => doc.hash)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      ctx.auditChain.lastHash = withHash.length > 0
        ? (withHash[withHash.length - 1].hash as string)
        : AUDIT_GENESIS;
    }
    const base: Omit<AuditLogDoc, 'prevHash' | 'hash'> = {
      id: newId(), createdAt: nowIso(), ...entry,
    };
    const prevHash = ctx.auditChain.lastHash;
    const doc: AuditLogDoc = { ...base, prevHash, hash: auditHash(prevHash, base) };
    await ctx.store.put('auditLogs', doc);
    ctx.auditChain.lastHash = doc.hash as string;
  });
  ctx.auditChain.tail = task.catch(() => undefined);
  try {
    await task;
  } catch {
    // 감사 로그 저장 실패가 본 작업을 막지 않습니다.
  }
}
