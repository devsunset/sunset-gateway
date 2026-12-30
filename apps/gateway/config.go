// 환경 변수 설정. 비밀값은 로그에 남기지 않습니다.
// Node판 apps/gateway/src/config.ts와 같은 환경변수·기본값을 씁니다.
package main

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Port             int
	Host             string
	DatabaseURL      string
	RedisURL         string
	JWTSecret        string
	JWTExpiresIn     string
	JWTIssuer        string
	JWTAudience      string
	AdminUsername    string
	AdminPassword    string
	SeedDemo         bool
	SampleServiceURL string
	AIBaseURL        string
	AIAPIKey         string
	AIModel          string
	MetricsToken     string
	LogLevel         string
	CORSOrigins      []string
	// TrustProxy: false | true | 홉 수(양수) | 신뢰 IP/CIDR 목록 중 하나만 유효합니다.
	TrustProxy     bool
	TrustProxyHops int
	TrustProxyList []string
	BodyLimitBytes int64
	OTLPEndpoint   string
}

func envOr(name string) string {
	return strings.TrimSpace(os.Getenv(name))
}

func loadConfig() Config {
	bodyLimit, err := strconv.ParseInt(envOr("BODY_LIMIT_BYTES"), 10, 64)
	if err != nil || bodyLimit <= 0 {
		bodyLimit = 10 * 1024 * 1024
	}
	portStr := envOr("GATEWAY_PORT")
	if portStr == "" {
		portStr = envOr("PORT")
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		port = 8280
	}
	cfg := Config{
		Port:          port,
		Host:          firstNonEmpty(envOr("HOST"), "0.0.0.0"),
		DatabaseURL:   envOr("DATABASE_URL"),
		RedisURL:      envOr("REDIS_URL"),
		JWTSecret:     firstNonEmpty(envOr("JWT_SECRET"), "sunset-gateway-dev-secret-change-me"),
		JWTExpiresIn:  firstNonEmpty(envOr("JWT_EXPIRES_IN"), "8h"),
		JWTIssuer:     firstNonEmpty(envOr("JWT_ISSUER"), "sunset-gateway"),
		JWTAudience:   firstNonEmpty(envOr("JWT_AUDIENCE"), "sunset-gateway-console"),
		AdminUsername: firstNonEmpty(envOr("ADMIN_USERNAME"), "admin"),
		AdminPassword: envOr("ADMIN_PASSWORD"),
		// 알려진 고정 데모 키가 운영에 남지 않도록 명시적으로 켤 때만 시드합니다.
		SeedDemo:         strings.EqualFold(envOr("SEED_DEMO"), "true"),
		SampleServiceURL: firstNonEmpty(envOr("SAMPLE_SERVICE_URL"), "http://localhost:8281"),
		AIBaseURL:        envOr("AI_BASE_URL"),
		AIAPIKey:         envOr("AI_API_KEY"),
		AIModel:          envOr("AI_MODEL"),
		MetricsToken:     envOr("METRICS_TOKEN"),
		LogLevel:         firstNonEmpty(envOr("LOG_LEVEL"), "info"),
		BodyLimitBytes:   bodyLimit,
		OTLPEndpoint:     envOr("OTEL_EXPORTER_OTLP_ENDPOINT"),
	}
	for _, part := range strings.Split(envOr("CORS_ORIGINS"), ",") {
		if part = strings.TrimSpace(part); part != "" {
			cfg.CORSOrigins = append(cfg.CORSOrigins, part)
		}
	}
	parseTrustProxy(&cfg, envOr("TRUST_PROXY"))
	return cfg
}

func parseTrustProxy(cfg *Config, raw string) {
	if raw == "" {
		return
	}
	switch strings.ToLower(raw) {
	case "true":
		cfg.TrustProxy = true
		return
	case "false":
		return
	}
	if n, err := strconv.Atoi(raw); err == nil && n >= 0 && strconv.Itoa(n) == raw {
		cfg.TrustProxyHops = n
		return
	}
	for _, part := range strings.Split(raw, ",") {
		if part = strings.TrimSpace(part); part != "" {
			cfg.TrustProxyList = append(cfg.TrustProxyList, part)
		}
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// 데모 전용 고정 키입니다. Node판 config.ts의 DEMO_*와 동일합니다(로컬 데모 전용, 운영 금지).
const demoAPIKey = "sg_demo_local_only_change_me"

// 로컬 데모 전용 암호화 키(32바이트 ASCII의 base64).
const demoEncryptionKeyB64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

// validateRuntimeConfig는 운영 기동 전 비밀값 강도를 검사합니다.
// 개발용 기본값·예시 플레이스홀더로 기동하면 누구나 관리자 토큰을 위조할 수 있어
// 시작 자체를 거부합니다.
func validateRuntimeConfig(cfg Config) error {
	secret := cfg.JWTSecret
	lower := strings.ToLower(secret)
	if len(secret) < 32 || strings.Contains(lower, "change-me") ||
		strings.Contains(lower, "dev-secret") || strings.Contains(lower, "example") {
		return errors.New("JWT_SECRET은 32자 이상의 무작위 값이어야 합니다(개발용 기본값·예시값 사용 금지)")
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		return errors.New("포트가 올바르지 않습니다")
	}
	if cfg.BodyLimitBytes < 1024 || cfg.BodyLimitBytes > 1024*1024*1024 {
		return errors.New("BODY_LIMIT_BYTES 범위가 올바르지 않습니다")
	}
	if expiry := parseJWTExpiresIn(cfg.JWTExpiresIn); expiry <= 0 || expiry > 30*24*time.Hour {
		return errors.New("JWT_EXPIRES_IN은 30일 이내여야 합니다")
	}
	return nil
}
