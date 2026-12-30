// 핫패스 경량화 캐시: 설정·라우트·클라이언트 스냅샷, 응답 캐시, 요청 로그 배치 큐.
package main

import (
	"context"
	"strings"
	"sync"
	"time"
)

type Snapshot struct {
	Routes   []RouteDoc
	Clients  []ClientDoc
	Settings map[string]any
}

// SnapshotCache: routes/clients/settings 인메모리 스냅샷(TTL 2초).
// 관리자 쓰기 시 즉시 무효화하므로 변경은 바로 반영됩니다.
type SnapshotCache struct {
	store    Store
	settings *SettingsService
	ttl      time.Duration

	mu        sync.Mutex
	snapshot  *Snapshot
	expiresAt time.Time
	loading   chan struct{}
	loadErr   error
}

func NewSnapshotCache(store Store, settings *SettingsService) *SnapshotCache {
	return &SnapshotCache{store: store, settings: settings, ttl: 2 * time.Second}
}

func (c *SnapshotCache) Get(ctx context.Context) (*Snapshot, error) {
	for {
		c.mu.Lock()
		if c.snapshot != nil && c.expiresAt.After(time.Now()) {
			snapshot := c.snapshot
			c.mu.Unlock()
			return snapshot, nil
		}
		if c.loading != nil {
			loading := c.loading
			c.mu.Unlock()
			select {
			case <-loading:
				c.mu.Lock()
				snapshot, err := c.snapshot, c.loadErr
				c.mu.Unlock()
				if snapshot != nil {
					return snapshot, nil
				}
				if err != nil {
					return nil, err
				}
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		loading := make(chan struct{})
		c.loading = loading
		c.mu.Unlock()

		routes, err := listTyped[RouteDoc](ctx, c.store, "routes")
		var clients []ClientDoc
		var settings map[string]any
		if err == nil {
			clients, err = listTyped[ClientDoc](ctx, c.store, "clients")
		}
		if err == nil {
			settings, err = c.settings.Values(ctx)
		}

		c.mu.Lock()
		if err == nil {
			c.snapshot = &Snapshot{Routes: routes, Clients: clients, Settings: settings}
			c.expiresAt = time.Now().Add(c.ttl)
		}
		c.loadErr = err
		c.loading = nil
		snapshot := c.snapshot
		close(loading)
		c.mu.Unlock()
		if err != nil {
			return nil, err
		}
		return snapshot, nil
	}
}

func (c *SnapshotCache) Invalidate() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.snapshot = nil
	c.expiresAt = time.Time{}
}

type CachedResponse struct {
	StatusCode int
	Headers    map[string]string
	Body       []byte
	ExpiresAt  time.Time
}

// ResponseCache: GET 응답 메모리 캐시(항목 500, 항목당 1MB, LRU).
type ResponseCache struct {
	mu              sync.Mutex
	entries         map[string]*CachedResponse
	order           []string
	maxEntries      int
	maxBytesPerItem int
}

func NewResponseCache() *ResponseCache {
	return &ResponseCache{
		entries:         map[string]*CachedResponse{},
		maxEntries:      500,
		maxBytesPerItem: 1024 * 1024,
	}
}

func (c *ResponseCache) Get(key string) *CachedResponse {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil
	}
	if !entry.ExpiresAt.After(time.Now()) {
		delete(c.entries, key)
		c.removeOrderLocked(key)
		return nil
	}
	c.touchLocked(key)
	return entry
}

func (c *ResponseCache) Set(key string, entry *CachedResponse) bool {
	if len(entry.Body) > c.maxBytesPerItem {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[key]; exists {
		c.touchLocked(key)
	} else {
		c.order = append(c.order, key)
	}
	c.entries[key] = entry
	for len(c.entries) > c.maxEntries && len(c.order) > 0 {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	return true
}

func (c *ResponseCache) InvalidateRoute(slug string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	prefix := slug + "|"
	kept := c.order[:0]
	for _, key := range c.order {
		if strings.HasPrefix(key, prefix) {
			delete(c.entries, key)
		} else {
			kept = append(kept, key)
		}
	}
	c.order = kept
}

func (c *ResponseCache) Size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

func (c *ResponseCache) touchLocked(key string) {
	c.removeOrderLocked(key)
	c.order = append(c.order, key)
}

func (c *ResponseCache) removeOrderLocked(key string) {
	for i, existing := range c.order {
		if existing == key {
			c.order = append(c.order[:i], c.order[i+1:]...)
			return
		}
	}
}

// LogQueue: 요청 로그 배치 큐. 250ms 또는 100건마다 배치 기록하고,
// 큐가 가득 차면 드롭하며 메트릭에 남깁니다. 응답 경로는 저장을 기다리지 않습니다.
type LogQueue struct {
	store     Store
	metrics   *Metrics
	maxQueue  int
	flushMs   time.Duration
	batchSize int

	mu       sync.Mutex
	queue    []RequestLogDoc
	timer    *time.Timer
	flushing chan struct{}
	Dropped  int64
}

func NewLogQueue(store Store, metrics *Metrics) *LogQueue {
	return &LogQueue{
		store: store, metrics: metrics,
		maxQueue: 10000, flushMs: 250 * time.Millisecond, batchSize: 100,
	}
}

func (q *LogQueue) Enqueue(log RequestLogDoc) {
	q.metrics.RecordGateway(log.RouteSlug, log.StatusCode, log.DurationMs)
	q.mu.Lock()
	if len(q.queue) >= q.maxQueue {
		q.Dropped++
		q.mu.Unlock()
		q.metrics.Inc("log_dropped", nil, 1)
		return
	}
	q.queue = append(q.queue, log)
	shouldFlush := len(q.queue) >= q.batchSize
	if !shouldFlush && q.timer == nil {
		q.timer = time.AfterFunc(q.flushMs, func() {
			q.mu.Lock()
			q.timer = nil
			q.mu.Unlock()
			_ = q.Flush(context.Background())
		})
	}
	q.mu.Unlock()
	if shouldFlush {
		go func() { _ = q.Flush(context.Background()) }()
	}
}

func (q *LogQueue) Flush(ctx context.Context) error {
	for {
		q.mu.Lock()
		if q.timer != nil {
			q.timer.Stop()
			q.timer = nil
		}
		if q.flushing != nil {
			flushing := q.flushing
			q.mu.Unlock()
			select {
			case <-flushing:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		if len(q.queue) == 0 {
			q.mu.Unlock()
			return nil
		}
		batch := q.queue
		q.queue = nil
		done := make(chan struct{})
		q.flushing = done
		q.mu.Unlock()

		// 배치 기록은 병렬로 수행합니다(커넥션 풀 범위 내).
		var wg sync.WaitGroup
		sem := make(chan struct{}, 10)
		for _, log := range batch {
			wg.Add(1)
			go func(log RequestLogDoc) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				if err := putTyped(context.Background(), q.store, "requestLogs", log.ID, log); err != nil {
					q.mu.Lock()
					q.Dropped++
					q.mu.Unlock()
					q.metrics.Inc("log_dropped", nil, 1)
				}
			}(log)
		}
		wg.Wait()

		q.mu.Lock()
		q.flushing = nil
		close(done)
		remaining := len(q.queue)
		q.mu.Unlock()
		if remaining == 0 {
			return nil
		}
	}
}

func (q *LogQueue) Depth() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.queue)
}

func (q *LogQueue) DroppedCount() int64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.Dropped
}
