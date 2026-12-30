// 문서 저장소 인터페이스. PostgreSQL(JSONB)과 메모리 구현이 같은 계약을 따릅니다.
// 요청 로그는 PostgreSQL에서 전용 테이블(request_logs)에 저장됩니다.
package main

import (
	"context"
	"encoding/json"
	"sync"
)

type Store interface {
	Kind() string // "postgres" | "memory"
	Init(ctx context.Context) error
	Close() error
	List(ctx context.Context, collection string) ([]json.RawMessage, error)
	Get(ctx context.Context, collection, id string) (json.RawMessage, error)
	Put(ctx context.Context, collection, id string, doc json.RawMessage) error
	Remove(ctx context.Context, collection, id string) (bool, error)
	PruneRequestLogs(ctx context.Context, beforeIso string) (int64, error)
}

// 타입 문서 조회 도우미.
func listTyped[T any](ctx context.Context, store Store, collection string) ([]T, error) {
	raws, err := store.List(ctx, collection)
	if err != nil {
		return nil, err
	}
	out := make([]T, 0, len(raws))
	for _, raw := range raws {
		var doc T
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, err
		}
		out = append(out, doc)
	}
	return out, nil
}

func getTyped[T any](ctx context.Context, store Store, collection, id string) (*T, error) {
	raw, err := store.Get(ctx, collection, id)
	if err != nil || raw == nil {
		return nil, err
	}
	var doc T
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return &doc, nil
}

func putTyped(ctx context.Context, store Store, collection, id string, doc any) error {
	raw, err := marshalNoEscape(doc)
	if err != nil {
		return err
	}
	return store.Put(ctx, collection, id, raw)
}

type MemoryStore struct {
	mu    sync.RWMutex
	data  map[string]map[string]json.RawMessage
	order map[string][]string
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		data:  map[string]map[string]json.RawMessage{},
		order: map[string][]string{},
	}
}

func (s *MemoryStore) Kind() string               { return "memory" }
func (s *MemoryStore) Init(context.Context) error { return nil }
func (s *MemoryStore) Close() error               { return nil }

func (s *MemoryStore) bucket(collection string) map[string]json.RawMessage {
	bucket, ok := s.data[collection]
	if !ok {
		bucket = map[string]json.RawMessage{}
		s.data[collection] = bucket
	}
	return bucket
}

func cloneRaw(raw json.RawMessage) json.RawMessage {
	out := make(json.RawMessage, len(raw))
	copy(out, raw)
	return out
}

func (s *MemoryStore) List(_ context.Context, collection string) ([]json.RawMessage, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	bucket := s.data[collection]
	out := make([]json.RawMessage, 0, len(bucket))
	for _, id := range s.order[collection] {
		if doc, ok := bucket[id]; ok {
			out = append(out, cloneRaw(doc))
		}
	}
	return out, nil
}

func (s *MemoryStore) Get(_ context.Context, collection, id string) (json.RawMessage, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	doc, ok := s.data[collection][id]
	if !ok {
		return nil, nil
	}
	return cloneRaw(doc), nil
}

func (s *MemoryStore) Put(_ context.Context, collection, id string, doc json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	bucket := s.bucket(collection)
	if _, exists := bucket[id]; !exists {
		s.order[collection] = append(s.order[collection], id)
	}
	bucket[id] = cloneRaw(doc)
	return nil
}

func (s *MemoryStore) Remove(_ context.Context, collection, id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bucket := s.data[collection]
	if _, ok := bucket[id]; !ok {
		return false, nil
	}
	delete(bucket, id)
	order := s.order[collection]
	for i, existing := range order {
		if existing == id {
			s.order[collection] = append(order[:i], order[i+1:]...)
			break
		}
	}
	return true, nil
}

func (s *MemoryStore) PruneRequestLogs(_ context.Context, beforeIso string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bucket := s.data["requestLogs"]
	var removed int64
	kept := s.order["requestLogs"][:0]
	for _, id := range s.order["requestLogs"] {
		var doc struct {
			CreatedAt string `json:"createdAt"`
		}
		_ = json.Unmarshal(bucket[id], &doc)
		if doc.CreatedAt < beforeIso {
			delete(bucket, id)
			removed++
		} else {
			kept = append(kept, id)
		}
	}
	s.order["requestLogs"] = kept
	return removed, nil
}
