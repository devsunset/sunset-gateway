// 속도 제한·세션용 키-값 저장소. Redis가 없으면 메모리 폴백을 씁니다.
// Redis 클라이언트는 필요한 명령(GET/SET/DEL/INCRBY/EXPIRE/PING)만
// 표준 라이브러리로 구현한 RESP 클라이언트입니다(외부 의존성 없음).
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

type KvStore interface {
	Kind() string // "redis" | "memory"
	Init(ctx context.Context) error
	Close() error
	Get(ctx context.Context, key string) (string, bool, error)
	Set(ctx context.Context, key, value string, ttlSeconds float64) error
	Delete(ctx context.Context, key string) error
	// Increment는 고정 윈도우 카운터입니다: 증가 후 현재 값, 첫 증가 시 TTL 설정.
	Increment(ctx context.Context, key string, ttlSeconds float64) (int64, error)
	IncrementBy(ctx context.Context, key string, amount int64, ttlSeconds float64) (int64, error)
	Ping(ctx context.Context) bool
}

type MemoryKv struct {
	mu   sync.Mutex
	data map[string]memoryKvEntry
	// order는 FIFO 축출 순서입니다(상한 도달 시 오래된 키부터 제거).
	order []string
}

const memoryKvMaxEntries = 50000

func (k *MemoryKv) trackLocked(key string) {
	if _, exists := k.data[key]; exists {
		return
	}
	// 만료·삭제된 키가 order에 영원히 쌓이지 않게 주기적으로 압축합니다.
	// (속도 제한·세션 키는 계속 새로 생기므로 방치하면 메모리 누수가 됩니다.)
	if len(k.order) > memoryKvMaxEntries*2 {
		kept := k.order[:0]
		for _, candidate := range k.order {
			if _, exists := k.data[candidate]; exists {
				kept = append(kept, candidate)
			}
		}
		k.order = kept
	}
	k.order = append(k.order, key)
	for len(k.data) >= memoryKvMaxEntries && len(k.order) > 0 {
		oldest := k.order[0]
		k.order = k.order[1:]
		delete(k.data, oldest)
	}
}

type memoryKvEntry struct {
	value     string
	expiresAt time.Time
}

func NewMemoryKv() *MemoryKv {
	return &MemoryKv{data: map[string]memoryKvEntry{}}
}

func (k *MemoryKv) Kind() string               { return "memory" }
func (k *MemoryKv) Init(context.Context) error { return nil }
func (k *MemoryKv) Ping(context.Context) bool  { return true }
func (k *MemoryKv) Close() error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.data = map[string]memoryKvEntry{}
	k.order = nil
	return nil
}

func (k *MemoryKv) aliveLocked(key string) (memoryKvEntry, bool) {
	entry, ok := k.data[key]
	if !ok {
		return entry, false
	}
	if !entry.expiresAt.After(time.Now()) {
		delete(k.data, key)
		return entry, false
	}
	return entry, true
}

func (k *MemoryKv) Get(_ context.Context, key string) (string, bool, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	entry, ok := k.aliveLocked(key)
	return entry.value, ok, nil
}

func (k *MemoryKv) Set(_ context.Context, key, value string, ttlSeconds float64) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.trackLocked(key)
	k.data[key] = memoryKvEntry{
		value:     value,
		expiresAt: time.Now().Add(time.Duration(ttlSeconds * float64(time.Second))),
	}
	return nil
}

func (k *MemoryKv) Delete(_ context.Context, key string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	delete(k.data, key)
	return nil
}

func (k *MemoryKv) Increment(ctx context.Context, key string, ttlSeconds float64) (int64, error) {
	return k.IncrementBy(ctx, key, 1, ttlSeconds)
}

func (k *MemoryKv) IncrementBy(_ context.Context, key string, amount int64, ttlSeconds float64) (int64, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	entry, ok := k.aliveLocked(key)
	if !ok {
		k.trackLocked(key)
		k.data[key] = memoryKvEntry{
			value:     strconv.FormatInt(amount, 10),
			expiresAt: time.Now().Add(time.Duration(ttlSeconds * float64(time.Second))),
		}
		return amount, nil
	}
	current, _ := strconv.ParseInt(entry.value, 10, 64)
	next := current + amount
	entry.value = strconv.FormatInt(next, 10)
	k.data[key] = entry
	return next, nil
}

// --- Redis RESP 클라이언트 ---

type redisConn struct {
	conn   net.Conn
	reader *bufio.Reader
}

type RedisKv struct {
	addr     string
	username string
	password string
	db       int
	useTLS   bool
	pool     chan *redisConn
	poolSize int
	mu       sync.Mutex
	closed   bool
}

func NewRedisKv(redisURL string) (*RedisKv, error) {
	u, err := url.Parse(redisURL)
	if err != nil {
		return nil, err
	}
	if u.Scheme != "redis" && u.Scheme != "rediss" {
		return nil, fmt.Errorf("지원하지 않는 Redis URL 스킴: %s", u.Scheme)
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		port = "6379"
	}
	kv := &RedisKv{
		addr:     net.JoinHostPort(host, port),
		useTLS:   u.Scheme == "rediss",
		pool:     make(chan *redisConn, 10),
		poolSize: 10,
	}
	if u.User != nil {
		kv.username = u.User.Username()
		kv.password, _ = u.User.Password()
	}
	if dbStr := strings.TrimPrefix(u.Path, "/"); dbStr != "" {
		kv.db, _ = strconv.Atoi(dbStr)
	}
	return kv, nil
}

func (k *RedisKv) Kind() string { return "redis" }

func (k *RedisKv) dial(ctx context.Context) (*redisConn, error) {
	dialer := net.Dialer{Timeout: 5 * time.Second}
	var conn net.Conn
	var err error
	if k.useTLS {
		host, _, _ := net.SplitHostPort(k.addr)
		tlsDialer := &tls.Dialer{
			NetDialer: &dialer,
			Config:    &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12},
		}
		conn, err = tlsDialer.DialContext(ctx, "tcp", k.addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", k.addr)
	}
	if err != nil {
		return nil, err
	}
	rc := &redisConn{conn: conn, reader: bufio.NewReader(conn)}
	if k.password != "" {
		args := []string{"AUTH"}
		if k.username != "" {
			args = append(args, k.username)
		}
		args = append(args, k.password)
		if _, err := rc.do(ctx, args...); err != nil {
			conn.Close()
			return nil, err
		}
	}
	if k.db != 0 {
		if _, err := rc.do(ctx, "SELECT", strconv.Itoa(k.db)); err != nil {
			conn.Close()
			return nil, err
		}
	}
	return rc, nil
}

func (rc *redisConn) do(ctx context.Context, args ...string) (any, error) {
	deadline := time.Now().Add(5 * time.Second)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = rc.conn.SetDeadline(deadline)
	var sb strings.Builder
	fmt.Fprintf(&sb, "*%d\r\n", len(args))
	for _, arg := range args {
		fmt.Fprintf(&sb, "$%d\r\n%s\r\n", len(arg), arg)
	}
	if _, err := rc.conn.Write([]byte(sb.String())); err != nil {
		return nil, err
	}
	return rc.readReply()
}

func (rc *redisConn) readReply() (any, error) {
	line, err := rc.reader.ReadString('\n')
	if err != nil {
		return nil, err
	}
	if len(line) < 3 {
		return nil, errors.New("Redis 응답 형식 오류")
	}
	prefix, payload := line[0], strings.TrimRight(line[1:], "\r\n")
	switch prefix {
	case '+':
		return payload, nil
	case '-':
		return nil, errors.New(payload)
	case ':':
		return strconv.ParseInt(payload, 10, 64)
	case '$':
		length, err := strconv.Atoi(payload)
		if err != nil || length < 0 {
			return nil, nil
		}
		if length > 16*1024*1024 {
			return nil, errors.New("Redis 응답이 너무 큽니다")
		}
		buf := make([]byte, length+2)
		total := 0
		for total < len(buf) {
			n, err := rc.reader.Read(buf[total:])
			if err != nil {
				return nil, err
			}
			total += n
		}
		return string(buf[:length]), nil
	case '*':
		length, err := strconv.Atoi(payload)
		if err != nil || length < 0 {
			return nil, nil
		}
		if length > 1024 {
			return nil, errors.New("Redis 응답이 너무 큽니다")
		}
		items := make([]any, length)
		for i := range items {
			items[i], err = rc.readReply()
			if err != nil {
				return nil, err
			}
		}
		return items, nil
	}
	return nil, errors.New("Redis 응답 형식 오류")
}

func (k *RedisKv) withConn(ctx context.Context, fn func(*redisConn) (any, error)) (any, error) {
	var rc *redisConn
	select {
	case rc = <-k.pool:
	default:
		var err error
		rc, err = k.dial(ctx)
		if err != nil {
			return nil, err
		}
	}
	result, err := fn(rc)
	if err != nil {
		rc.conn.Close()
		return nil, err
	}
	k.mu.Lock()
	closed := k.closed
	k.mu.Unlock()
	if closed {
		rc.conn.Close()
		return result, nil
	}
	select {
	case k.pool <- rc:
	default:
		rc.conn.Close()
	}
	return result, nil
}

func (k *RedisKv) Init(ctx context.Context) error {
	_, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		return rc.do(ctx, "PING")
	})
	return err
}

func (k *RedisKv) Close() error {
	k.mu.Lock()
	k.closed = true
	k.mu.Unlock()
	for {
		select {
		case rc := <-k.pool:
			rc.conn.Close()
		default:
			return nil
		}
	}
}

func (k *RedisKv) Ping(ctx context.Context) bool {
	result, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		return rc.do(ctx, "PING")
	})
	return err == nil && result == "PONG"
}

func (k *RedisKv) Get(ctx context.Context, key string) (string, bool, error) {
	result, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		return rc.do(ctx, "GET", key)
	})
	if err != nil || result == nil {
		return "", false, err
	}
	value, _ := result.(string)
	return value, true, nil
}

func (k *RedisKv) Set(ctx context.Context, key, value string, ttlSeconds float64) error {
	ex := int64(math.Ceil(ttlSeconds))
	if ex < 1 {
		ex = 1
	}
	_, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		return rc.do(ctx, "SET", key, value, "EX", strconv.FormatInt(ex, 10))
	})
	return err
}

func (k *RedisKv) Delete(ctx context.Context, key string) error {
	_, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		return rc.do(ctx, "DEL", key)
	})
	return err
}

func (k *RedisKv) Increment(ctx context.Context, key string, ttlSeconds float64) (int64, error) {
	return k.IncrementBy(ctx, key, 1, ttlSeconds)
}

func (k *RedisKv) IncrementBy(ctx context.Context, key string, amount int64, ttlSeconds float64) (int64, error) {
	result, err := k.withConn(ctx, func(rc *redisConn) (any, error) {
		value, err := rc.do(ctx, "INCRBY", key, strconv.FormatInt(amount, 10))
		if err != nil {
			return nil, err
		}
		if intValue, ok := value.(int64); ok && intValue == amount {
			ex := int64(math.Ceil(ttlSeconds))
			if ex < 1 {
				ex = 1
			}
			if _, err := rc.do(ctx, "EXPIRE", key, strconv.FormatInt(ex, 10)); err != nil {
				return nil, err
			}
		}
		return value, nil
	})
	if err != nil {
		return 0, err
	}
	value, _ := result.(int64)
	return value, nil
}
