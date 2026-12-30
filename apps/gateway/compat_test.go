package main

import (
	"bufio"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Node판 bcryptjs가 만든 $2b$ 해시를 Go판이 그대로 검증하는지 확인합니다.
func TestNodeBcryptCompatibility(t *testing.T) {
	nodeHash := "$2b$12$2JrdMZa.A0mufbTCvs9Sxu54dYKNuGNv/7b8w4YxMcAcM7cZpUrjO"
	if !verifyPassword("compat-password", nodeHash) {
		t.Fatal("bcryptjs hash must verify")
	}
	if verifyPassword("wrong-password", nodeHash) {
		t.Fatal("wrong password must not verify")
	}
}

// Node판 jsonwebtoken 형식(HS256, 같은 클레임 순서)의 토큰을 Go판이 그대로
// 검증하는지 확인합니다. 고정 픽스처는 만료로 깨지므로 현재 시각으로 생성합니다.
func TestNodeJWTCompatibility(t *testing.T) {
	cfg := Config{
		JWTSecret: "test-secret", JWTIssuer: "sunset-gateway",
		JWTAudience: "sunset-gateway-console",
	}
	now := time.Now().Unix()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(
		`{"sub":"user-1","username":"admin","iat":%d,"exp":%d,"aud":"sunset-gateway-console","iss":"sunset-gateway"}`,
		now, now+8*60*60)))
	mac := hmac.New(sha256.New, []byte(cfg.JWTSecret))
	mac.Write([]byte(header + "." + payload))
	nodeToken := header + "." + payload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	claims, err := verifyToken(cfg, nodeToken)
	if err != nil {
		t.Fatalf("jsonwebtoken token must verify: %v", err)
	}
	if claims.Subject != "user-1" || claims.Username != "admin" {
		t.Fatalf("claims: %+v", claims)
	}
	// Go판이 서명한 토큰의 클레임 형태도 같습니다.
	cfg.JWTExpiresIn = "8h"
	token, err := signToken(cfg, &UserDoc{ID: "user-1", Username: "admin"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyToken(cfg, token); err != nil {
		t.Fatalf("go token verify: %v", err)
	}
	if got := parseJWTExpiresIn("120"); got != 120*time.Millisecond {
		t.Fatalf("bare number is ms in jsonwebtoken/ms: %v", got)
	}
	if got := parseJWTExpiresIn("8h"); got != 8*time.Hour {
		t.Fatalf("8h: %v", got)
	}
}

func TestLoadConfigEnv(t *testing.T) {
	t.Setenv("GATEWAY_PORT", "9999")
	t.Setenv("CORS_ORIGINS", "https://a.example, https://b.example")
	t.Setenv("TRUST_PROXY", "10.0.0.0/8,127.0.0.1")
	t.Setenv("SEED_DEMO", "false")
	t.Setenv("BODY_LIMIT_BYTES", "12345")
	cfg := loadConfig()
	if cfg.Port != 9999 || len(cfg.CORSOrigins) != 2 || len(cfg.TrustProxyList) != 2 ||
		cfg.SeedDemo || cfg.BodyLimitBytes != 12345 {
		t.Fatalf("config: %+v", cfg)
	}
}

// 가짜 Redis 서버로 RESP 클라이언트 명령 인코딩·응답 파싱을 검증합니다.
func TestRedisKvProtocol(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var mu sync.Mutex
	data := map[string]string{}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go handleFakeRedis(conn, &mu, data)
		}
	}()
	kv, err := NewRedisKv("redis://user:pass@" + listener.Addr().String() + "/2")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := kv.Init(ctx); err != nil {
		t.Fatalf("redis init: %v", err)
	}
	defer kv.Close()
	if !kv.Ping(ctx) {
		t.Fatal("redis ping")
	}
	if err := kv.Set(ctx, "session:abc", `{"clientId":"c1"}`, 1800); err != nil {
		t.Fatal(err)
	}
	value, ok, err := kv.Get(ctx, "session:abc")
	if err != nil || !ok || value != `{"clientId":"c1"}` {
		t.Fatalf("redis get: %q %v %v", value, ok, err)
	}
	if _, ok, _ := kv.Get(ctx, "missing"); ok {
		t.Fatal("missing key must not exist")
	}
	for i := int64(1); i <= 3; i++ {
		count, err := kv.Increment(ctx, "rl:route:sample:1", 70)
		if err != nil || count != i {
			t.Fatalf("increment: %d %v", count, err)
		}
	}
	count, err := kv.IncrementBy(ctx, "metrics:cache_requests|result=hit", 4, 3600)
	if err != nil || count != 4 {
		t.Fatalf("incrementBy: %d %v", count, err)
	}
	if err := kv.Delete(ctx, "session:abc"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := kv.Get(ctx, "session:abc"); ok {
		t.Fatal("deleted key must not exist")
	}
}

func handleFakeRedis(conn net.Conn, mu *sync.Mutex, data map[string]string) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	for {
		args, err := readRESPCommand(reader)
		if err != nil {
			return
		}
		if len(args) == 0 {
			continue
		}
		mu.Lock()
		switch strings.ToUpper(args[0]) {
		case "AUTH", "SELECT":
			_, _ = conn.Write([]byte("+OK\r\n"))
		case "EXPIRE":
			_, _ = conn.Write([]byte(":1\r\n"))
		case "PING":
			_, _ = conn.Write([]byte("+PONG\r\n"))
		case "GET":
			value, ok := data[args[1]]
			if !ok {
				_, _ = conn.Write([]byte("$-1\r\n"))
			} else {
				_, _ = fmt.Fprintf(conn, "$%d\r\n%s\r\n", len(value), value)
			}
		case "SET":
			data[args[1]] = args[2]
			_, _ = conn.Write([]byte("+OK\r\n"))
		case "DEL":
			delete(data, args[1])
			_, _ = conn.Write([]byte(":1\r\n"))
		case "INCRBY":
			current, _ := strconv.ParseInt(data[args[1]], 10, 64)
			amount, _ := strconv.ParseInt(args[2], 10, 64)
			current += amount
			data[args[1]] = strconv.FormatInt(current, 10)
			_, _ = fmt.Fprintf(conn, ":%d\r\n", current)
		default:
			_, _ = conn.Write([]byte("-ERR unknown command\r\n"))
		}
		mu.Unlock()
	}
}

func readRESPCommand(reader *bufio.Reader) ([]string, error) {
	line, err := reader.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	if !strings.HasPrefix(line, "*") {
		return nil, fmt.Errorf("expected array, got %q", line)
	}
	count, err := strconv.Atoi(line[1:])
	if err != nil {
		return nil, err
	}
	args := make([]string, 0, count)
	for i := 0; i < count; i++ {
		header, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		length, err := strconv.Atoi(strings.TrimRight(header[1:], "\r\n"))
		if err != nil {
			return nil, err
		}
		buf := make([]byte, length+2)
		total := 0
		for total < len(buf) {
			n, err := reader.Read(buf[total:])
			if err != nil {
				return nil, err
			}
			total += n
		}
		args = append(args, string(buf[:length]))
	}
	return args, nil
}
