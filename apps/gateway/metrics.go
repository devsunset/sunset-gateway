// Prometheus 텍스트 메트릭 수집기(인메모리 카운터).
package main

import (
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

type DependencyStatus struct {
	Store           string
	StoreConfigured bool
	StoreFallback   bool
	Kv              string
	KvConfigured    bool
	KvFallback      bool
}

type Metrics struct {
	mu            sync.Mutex
	requests      map[string]int64
	durations     map[string]*durationBucket
	counters      map[string]int64
	pendingShared map[string]int64
	StartedAt     time.Time
}

type durationBucket struct {
	sum   int64
	count int64
}

func NewMetrics() *Metrics {
	return &Metrics{
		requests:      map[string]int64{},
		durations:     map[string]*durationBucket{},
		counters:      map[string]int64{},
		pendingShared: map[string]int64{},
		StartedAt:     time.Now(),
	}
}

func escapeLabelValue(value string) string {
	value = strings.ReplaceAll(value, `\`, `\\`)
	value = strings.ReplaceAll(value, `"`, `\"`)
	value = strings.ReplaceAll(value, "\n", `\n`)
	return value
}

func labelText(labels map[string]string) string {
	if len(labels) == 0 {
		return ""
	}
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf(`%s="%s"`, k, escapeLabelValue(labels[k])))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (m *Metrics) RecordGateway(routeSlug string, statusCode int, durationMs int64) {
	// 공격자가 임의 슬러그로 라벨 카디널리티를 무한히 늘리지 못하게 합니다.
	if !slugRe.MatchString(routeSlug) {
		routeSlug = "_invalid"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.durations[routeSlug]; !exists && len(m.durations) >= 1000 {
		routeSlug = "_other"
	}
	m.requests[fmt.Sprintf("%s|%d", routeSlug, statusCode)]++
	bucket := m.durations[routeSlug]
	if bucket == nil {
		bucket = &durationBucket{}
		m.durations[routeSlug] = bucket
	}
	bucket.sum += durationMs
	bucket.count++
	m.pendingShared[fmt.Sprintf("requests|%s|%d", routeSlug, statusCode)]++
}

func (m *Metrics) Inc(name string, labels map[string]string, amount int64) {
	if amount == 0 {
		amount = 1
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.counters[name+labelText(labels)] += amount
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+labels[k])
	}
	m.pendingShared[name+"|"+strings.Join(parts, ",")] += amount
}

func (m *Metrics) CounterValue(name string, labels map[string]string) int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.counters[name+labelText(labels)]
}

func (m *Metrics) DrainShared() map[string]int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	drained := m.pendingShared
	m.pendingShared = map[string]int64{}
	return drained
}

func (m *Metrics) RestoreShared(drained map[string]int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for key, amount := range drained {
		m.pendingShared[key] += amount
	}
}

type metricsExtra struct {
	CircuitsOpen         int
	Status               DependencyStatus
	LogQueueDepth        int
	ResponseCacheEntries int
	KeyCacheEntries      int
}

func (m *Metrics) Render(extra metricsExtra) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var lines []string
	add := func(line string) { lines = append(lines, line) }
	add("# HELP sunset_gateway_up 게이트웨이 가동 여부")
	add("# TYPE sunset_gateway_up gauge")
	add("sunset_gateway_up 1")
	add("# HELP sunset_gateway_uptime_seconds 가동 시간(초)")
	add("# TYPE sunset_gateway_uptime_seconds gauge")
	add(fmt.Sprintf("sunset_gateway_uptime_seconds %d", int64(time.Since(m.StartedAt).Seconds())))
	add("# HELP sunset_gateway_requests_total 게이트웨이 중계 요청 수")
	add("# TYPE sunset_gateway_requests_total counter")
	for _, key := range sortedKeys(m.requests) {
		route, status, _ := strings.Cut(key, "|")
		add(fmt.Sprintf(`sunset_gateway_requests_total{route="%s",status="%s"} %d`,
			escapeLabelValue(route), escapeLabelValue(status), m.requests[key]))
	}
	add("# HELP sunset_gateway_request_duration_ms_sum 라우트별 소요 시간 합(ms)")
	add("# TYPE sunset_gateway_request_duration_ms_sum counter")
	durationKeys := make([]string, 0, len(m.durations))
	for k := range m.durations {
		durationKeys = append(durationKeys, k)
	}
	sort.Strings(durationKeys)
	for _, route := range durationKeys {
		bucket := m.durations[route]
		add(fmt.Sprintf(`sunset_gateway_request_duration_ms_sum{route="%s"} %d`, escapeLabelValue(route), bucket.sum))
		add(fmt.Sprintf(`sunset_gateway_request_duration_ms_count{route="%s"} %d`, escapeLabelValue(route), bucket.count))
	}
	byName := map[string][][2]any{}
	for key, value := range m.counters {
		name, labels := key, ""
		if brace := strings.Index(key, "{"); brace >= 0 {
			name, labels = key[:brace], key[brace:]
		}
		byName[name] = append(byName[name], [2]any{labels, value})
	}
	help := map[string]string{
		"cache_requests":      "응답 캐시 hit/miss 수",
		"log_dropped":         "로그 큐 포화로 드롭된 요청 로그 수",
		"encryption_requests": "암호화 버전별 요청 수",
		"key_cache":           "암호화 키 캐시 hit/miss 수",
		"trace_spans_dropped": "트레이스 스팬 드롭 수",
	}
	names := make([]string, 0, len(byName))
	for name := range byName {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		entries := byName[name]
		sort.Slice(entries, func(i, j int) bool {
			return entries[i][0].(string) < entries[j][0].(string)
		})
		helpText := help[name]
		if helpText == "" {
			helpText = name
		}
		add(fmt.Sprintf("# HELP sunset_gateway_%s_total %s", name, helpText))
		add(fmt.Sprintf("# TYPE sunset_gateway_%s_total counter", name))
		for _, entry := range entries {
			add(fmt.Sprintf("sunset_gateway_%s_total%s %d", name, entry[0], entry[1]))
		}
	}
	for _, name := range []string{"cache_requests", "log_dropped", "encryption_requests"} {
		if _, ok := byName[name]; !ok {
			add(fmt.Sprintf("# HELP sunset_gateway_%s_total %s", name, help[name]))
			add(fmt.Sprintf("# TYPE sunset_gateway_%s_total counter", name))
			add(fmt.Sprintf("sunset_gateway_%s_total 0", name))
		}
	}
	add("# HELP sunset_gateway_circuit_breakers_open 열린 서킷 브레이커 수")
	add("# TYPE sunset_gateway_circuit_breakers_open gauge")
	add(fmt.Sprintf("sunset_gateway_circuit_breakers_open %d", extra.CircuitsOpen))
	add("# HELP sunset_gateway_log_queue_depth 로그 큐 대기 건수")
	add("# TYPE sunset_gateway_log_queue_depth gauge")
	add(fmt.Sprintf("sunset_gateway_log_queue_depth %d", extra.LogQueueDepth))
	add("# HELP sunset_gateway_response_cache_entries 응답 캐시 항목 수")
	add("# TYPE sunset_gateway_response_cache_entries gauge")
	add(fmt.Sprintf("sunset_gateway_response_cache_entries %d", extra.ResponseCacheEntries))
	add("# HELP sunset_gateway_key_cache_entries 암호화 키 캐시 항목 수")
	add("# TYPE sunset_gateway_key_cache_entries gauge")
	add(fmt.Sprintf("sunset_gateway_key_cache_entries %d", extra.KeyCacheEntries))
	add("# HELP sunset_gateway_dependency_fallback 의존성 메모리 폴백 여부(1=폴백)")
	add("# TYPE sunset_gateway_dependency_fallback gauge")
	add(fmt.Sprintf(`sunset_gateway_dependency_fallback{dependency="database"} %d`, boolToInt(extra.Status.StoreFallback)))
	add(fmt.Sprintf(`sunset_gateway_dependency_fallback{dependency="redis"} %d`, boolToInt(extra.Status.KvFallback)))
	return strings.Join(lines, "\n") + "\n"
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
