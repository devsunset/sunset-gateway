// 서킷 브레이커·메트릭 카운터의 Redis(kv) 공유.
package main

import (
	"context"
	"encoding/json"
	"sync"
	"time"
)

type CircuitState struct {
	Failures         int
	OpenUntil        int64 // unix milli
	HalfOpenInFlight bool
}

const (
	circuitTTLSeconds = 3600
	metricTTLSeconds  = 7 * 24 * 3600
	syncFlushInterval = 2 * time.Second
	pullInterval      = 1 * time.Second
)

type SharedStateSync struct {
	kv           KvStore
	metrics      *Metrics
	circuits     *circuitStore
	forceEnabled bool

	mu         sync.Mutex
	dirty      map[string]bool
	lastPullAt map[string]time.Time
	stop       chan struct{}
	stopped    chan struct{}
}

func NewSharedStateSync(kv KvStore, metrics *Metrics, circuits *circuitStore, forceEnabled bool) *SharedStateSync {
	return &SharedStateSync{
		kv: kv, metrics: metrics, circuits: circuits, forceEnabled: forceEnabled,
		dirty: map[string]bool{}, lastPullAt: map[string]time.Time{},
	}
}

func (s *SharedStateSync) Enabled() bool {
	return s.forceEnabled || s.kv.Kind() == "redis"
}

func (s *SharedStateSync) Start() {
	if !s.Enabled() || s.stop != nil {
		return
	}
	s.stop = make(chan struct{})
	s.stopped = make(chan struct{})
	go func() {
		defer close(s.stopped)
		ticker := time.NewTicker(syncFlushInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				_ = s.Flush(context.Background())
			case <-s.stop:
				return
			}
		}
	}()
}

func (s *SharedStateSync) Stop() {
	if s.stop == nil {
		return
	}
	close(s.stop)
	<-s.stopped
	s.stop = nil
}

func (s *SharedStateSync) MarkCircuitDirty(key string) {
	if !s.Enabled() {
		return
	}
	s.mu.Lock()
	s.dirty[key] = true
	s.mu.Unlock()
}

// PullCircuit: 다른 인스턴스가 kv에 반영한 서킷 상태를 읽어옵니다(키당 1초에 1회).
func (s *SharedStateSync) PullCircuit(ctx context.Context, key string) {
	if !s.Enabled() {
		return
	}
	now := time.Now()
	s.mu.Lock()
	if now.Sub(s.lastPullAt[key]) < pullInterval {
		s.mu.Unlock()
		return
	}
	s.lastPullAt[key] = now
	s.mu.Unlock()

	raw, ok, err := s.kv.Get(ctx, "circuit:"+key)
	if err != nil || !ok {
		return
	}
	var remote struct {
		Failures  int   `json:"failures"`
		OpenUntil int64 `json:"openUntil"`
	}
	if err := json.Unmarshal([]byte(raw), &remote); err != nil {
		return
	}
	s.circuits.mergeRemote(key, remote.Failures, remote.OpenUntil)
}

func (s *SharedStateSync) Flush(ctx context.Context) error {
	if !s.Enabled() {
		return nil
	}
	s.mu.Lock()
	dirty := make([]string, 0, len(s.dirty))
	for key := range s.dirty {
		dirty = append(dirty, key)
	}
	s.dirty = map[string]bool{}
	s.mu.Unlock()

	var wg sync.WaitGroup
	for _, key := range dirty {
		circuit, ok := s.circuits.get(key)
		if !ok {
			continue
		}
		wg.Add(1)
		go func(key string, circuit CircuitState) {
			defer wg.Done()
			payload, _ := marshalNoEscape(map[string]any{
				"failures": circuit.Failures, "openUntil": circuit.OpenUntil,
			})
			_ = s.kv.Set(ctx, "circuit:"+key, string(payload), circuitTTLSeconds)
		}(key, circuit)
	}
	wg.Wait()

	deltas := s.metrics.DrainShared()
	if len(deltas) == 0 {
		return nil
	}
	var firstErr error
	var errMu sync.Mutex
	for key, amount := range deltas {
		wg.Add(1)
		go func(key string, amount int64) {
			defer wg.Done()
			if _, err := s.kv.IncrementBy(ctx, "metrics:"+key, amount, metricTTLSeconds); err != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = err
				}
				errMu.Unlock()
			}
		}(key, amount)
	}
	wg.Wait()
	if firstErr != nil {
		s.metrics.RestoreShared(deltas)
		return firstErr
	}
	return nil
}

// circuitStore: 서킷·업스트림 헬스·LB 가중치를 한 락으로 보호합니다.
type circuitStore struct {
	mu       sync.Mutex
	circuits map[string]*CircuitState
	health   map[string]string
	lbWeight map[string]int
}

func newCircuitStore() *circuitStore {
	return &circuitStore{
		circuits: map[string]*CircuitState{},
		health:   map[string]string{},
		lbWeight: map[string]int{},
	}
}

func (s *circuitStore) get(key string) (CircuitState, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	circuit, ok := s.circuits[key]
	if !ok {
		return CircuitState{}, false
	}
	return *circuit, true
}

func (s *circuitStore) mergeRemote(key string, failures int, openUntil int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	local := s.circuits[key]
	if local == nil {
		local = &CircuitState{}
		s.circuits[key] = local
	}
	if openUntil > local.OpenUntil {
		local.OpenUntil = openUntil
		if failures > local.Failures {
			local.Failures = failures
		}
	}
}

func (s *circuitStore) label(slug string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	halfOpen := false
	now := time.Now().UnixMilli()
	prefix := slug + "|"
	for key, circuit := range s.circuits {
		if len(key) < len(prefix) || key[:len(prefix)] != prefix {
			continue
		}
		if circuit.OpenUntil > now {
			return "open"
		}
		if circuit.OpenUntil != 0 {
			halfOpen = true
		}
	}
	if halfOpen {
		return "half-open"
	}
	return "closed"
}

func (s *circuitStore) removeRoute(slug string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prefix := slug + "|"
	for key := range s.circuits {
		if len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			delete(s.circuits, key)
		}
	}
	for key := range s.health {
		if len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			delete(s.health, key)
		}
	}
	for key := range s.lbWeight {
		if len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			delete(s.lbWeight, key)
		}
	}
}
