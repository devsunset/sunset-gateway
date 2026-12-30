// W3C traceparent 전파와 OTLP/HTTP JSON 스팬 배치 전송.
// 무거운 OTEL SDK 의존성 없이 fetch로 직접 전송합니다.
import type { Metrics } from './metrics.js';
import type { TraceContext } from './util.js';

export interface SpanRecord {
  trace: TraceContext;
  name: string;
  startMs: number;
  endMs: number;
  statusCode: number;
  attributes: Record<string, string | number | boolean>;
}

const MAX_QUEUED_SPANS = 1000;
const BATCH_SIZE = 100;
const FLUSH_MS = 5000;

export class Tracer {
  private queue: SpanRecord[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly endpoint: string | null;

  constructor(endpoint: string | null, private readonly metrics: Metrics) {
    // OTEL_EXPORTER_OTLP_ENDPOINT는 보통 베이스 URL이라 /v1/traces를 붙입니다.
    this.endpoint = endpoint
      ? (endpoint.replace(/\/$/, '').endsWith('/v1/traces')
        ? endpoint.replace(/\/$/, '')
        : `${endpoint.replace(/\/$/, '')}/v1/traces`)
      : null;
  }

  get enabled(): boolean {
    return this.endpoint !== null;
  }

  record(span: SpanRecord): void {
    if (!this.endpoint || !span.trace.sampled) return;
    if (this.queue.length >= MAX_QUEUED_SPANS) {
      this.metrics.inc('trace_spans_dropped');
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= BATCH_SIZE) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, FLUSH_MS);
      this.timer.unref?.();
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.endpoint || this.queue.length === 0) return;
    const spans = this.queue;
    this.queue = [];
    const payload = {
      resourceSpans: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'sunset-gateway' } },
          ],
        },
        scopeSpans: [{
          scope: { name: 'sunset-gateway' },
          spans: spans.map((span) => ({
            traceId: span.trace.traceId,
            spanId: span.trace.spanId,
            ...(span.trace.parentSpanId ? { parentSpanId: span.trace.parentSpanId } : {}),
            name: span.name,
            kind: 2, // SPAN_KIND_SERVER
            startTimeUnixNano: String(BigInt(span.startMs) * 1000000n),
            endTimeUnixNano: String(BigInt(span.endMs) * 1000000n),
            attributes: Object.entries(span.attributes).map(([key, value]) => ({
              key,
              value: typeof value === 'number'
                ? { intValue: String(Math.round(value)) }
                : typeof value === 'boolean'
                  ? { boolValue: value }
                  : { stringValue: String(value) },
            })),
            status: { code: span.statusCode >= 500 ? 2 : 1 },
          })),
        }],
      }],
    };
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) this.metrics.inc('trace_spans_dropped', {}, spans.length);
    } catch {
      // 수집기 장애가 게이트웨이 응답을 막지 않습니다. 드롭만 메트릭에 남깁니다.
      this.metrics.inc('trace_spans_dropped', {}, spans.length);
    }
  }

  get depth(): number {
    return this.queue.length;
  }
}
