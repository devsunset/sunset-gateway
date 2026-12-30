// W3C traceparent 전파와 OTLP/HTTP JSON 스팬 배치 전송.
// 무거운 OTEL SDK 의존성 없이 표준 HTTP 클라이언트로 직접 전송합니다.
package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

type spanRecord struct {
	Trace      traceContext
	Name       string
	StartMs    int64
	EndMs      int64
	StatusCode int
	Attributes map[string]any
}

const (
	maxQueuedSpans = 1000
	spanBatchSize  = 100
	spanFlushDelay = 5 * time.Second
)

type Tracer struct {
	endpoint string
	metrics  *Metrics
	client   *http.Client

	mu    sync.Mutex
	queue []spanRecord
	timer *time.Timer
}

func NewTracer(endpoint string, metrics *Metrics) *Tracer {
	normalized := ""
	if endpoint != "" {
		trimmed := strings.TrimSuffix(endpoint, "/")
		if strings.HasSuffix(trimmed, "/v1/traces") {
			normalized = trimmed
		} else {
			normalized = trimmed + "/v1/traces"
		}
	}
	return &Tracer{
		endpoint: normalized,
		metrics:  metrics,
		client:   &http.Client{Timeout: 5 * time.Second},
	}
}

func (t *Tracer) Enabled() bool { return t.endpoint != "" }

func (t *Tracer) Record(span spanRecord) {
	if t.endpoint == "" || !span.Trace.Sampled {
		return
	}
	t.mu.Lock()
	if len(t.queue) >= maxQueuedSpans {
		t.mu.Unlock()
		t.metrics.Inc("trace_spans_dropped", nil, 1)
		return
	}
	t.queue = append(t.queue, span)
	shouldFlush := len(t.queue) >= spanBatchSize
	if !shouldFlush && t.timer == nil {
		t.timer = time.AfterFunc(spanFlushDelay, func() {
			t.mu.Lock()
			t.timer = nil
			t.mu.Unlock()
			_ = t.Flush(context.Background())
		})
	}
	t.mu.Unlock()
	if shouldFlush {
		go func() { _ = t.Flush(context.Background()) }()
	}
}

func (t *Tracer) Flush(ctx context.Context) error {
	t.mu.Lock()
	if t.timer != nil {
		t.timer.Stop()
		t.timer = nil
	}
	if t.endpoint == "" || len(t.queue) == 0 {
		t.mu.Unlock()
		return nil
	}
	spans := t.queue
	t.queue = nil
	t.mu.Unlock()

	spanPayloads := make([]map[string]any, 0, len(spans))
	for _, span := range spans {
		attributes := make([]map[string]any, 0, len(span.Attributes))
		for key, value := range span.Attributes {
			var attrValue map[string]any
			switch v := value.(type) {
			case int:
				attrValue = map[string]any{"intValue": itoa(int64(v))}
			case int64:
				attrValue = map[string]any{"intValue": itoa(v)}
			case bool:
				attrValue = map[string]any{"boolValue": v}
			default:
				attrValue = map[string]any{"stringValue": stringify(v)}
			}
			attributes = append(attributes, map[string]any{"key": key, "value": attrValue})
		}
		statusCode := 1
		if span.StatusCode >= 500 {
			statusCode = 2
		}
		payload := map[string]any{
			"traceId":           span.Trace.TraceID,
			"spanId":            span.Trace.SpanID,
			"name":              span.Name,
			"kind":              2, // SPAN_KIND_SERVER
			"startTimeUnixNano": itoa(span.StartMs * 1000000),
			"endTimeUnixNano":   itoa(span.EndMs * 1000000),
			"attributes":        attributes,
			"status":            map[string]any{"code": statusCode},
		}
		if span.Trace.ParentSpanID != "" {
			payload["parentSpanId"] = span.Trace.ParentSpanID
		}
		spanPayloads = append(spanPayloads, payload)
	}
	body, err := marshalNoEscape(map[string]any{
		"resourceSpans": []any{
			map[string]any{
				"resource": map[string]any{
					"attributes": []any{
						map[string]any{
							"key":   "service.name",
							"value": map[string]any{"stringValue": "sunset-gateway"},
						},
					},
				},
				"scopeSpans": []any{
					map[string]any{
						"scope": map[string]any{"name": "sunset-gateway"},
						"spans": spanPayloads,
					},
				},
			},
		},
	})
	if err != nil {
		t.metrics.Inc("trace_spans_dropped", nil, int64(len(spans)))
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpoint, bytes.NewReader(body))
	if err != nil {
		t.metrics.Inc("trace_spans_dropped", nil, int64(len(spans)))
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.client.Do(req)
	if err != nil {
		t.metrics.Inc("trace_spans_dropped", nil, int64(len(spans)))
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024*1024))
	resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.metrics.Inc("trace_spans_dropped", nil, int64(len(spans)))
	}
	return nil
}

func (t *Tracer) Depth() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.queue)
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	negative := v < 0
	if negative {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if negative {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
