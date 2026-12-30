package main

import (
	"context"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var settingDefaults = map[string]any{
	"gateway.defaultRateLimitPerMinute": float64(600),
	"gateway.circuitBreakerThreshold":   float64(5),
	"gateway.circuitBreakerResetMs":     float64(30000),
	// 사설 IP 업스트림 허용 여부(SSRF 정책). 내부 서비스 중계가 본래 용도라 기본 허용.
	"gateway.allowPrivateUpstream": true,
	"log.retentionDays":            float64(30),
	"upload.maxBytes":              float64(10 * 1024 * 1024),
	"upload.allowedExtensions": []any{
		"jpg", "jpeg", "png", "gif", "webp", "pdf", "txt", "csv", "json", "zip", "mp4", "mp3",
		"doc", "docx", "xls", "xlsx", "ppt", "pptx", "hwp",
	},
	"ai.enabled":         true,
	"session.ttlMinutes": float64(30),
}

func settingKeys() []string {
	keys := make([]string, 0, len(settingDefaults))
	for k := range settingDefaults {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func isSettingKey(key string) bool {
	_, ok := settingDefaults[key]
	return ok
}

func cloneSettings(values map[string]any) map[string]any {
	out := make(map[string]any, len(values))
	for k, v := range values {
		if list, ok := v.([]any); ok {
			copied := make([]any, len(list))
			copy(copied, list)
			out[k] = copied
		} else {
			out[k] = v
		}
	}
	return out
}

// SettingsService: 값은 2초 스냅샷 캐시로 읽고, 수정 시 즉시 무효화합니다.
type SettingsService struct {
	store        Store
	mu           sync.Mutex
	cached       map[string]any
	expiresAt    time.Time
	OnInvalidate func()
}

func NewSettingsService(store Store) *SettingsService {
	return &SettingsService{store: store}
}

func (s *SettingsService) Values(ctx context.Context) (map[string]any, error) {
	s.mu.Lock()
	if s.cached != nil && s.expiresAt.After(time.Now()) {
		values := cloneSettings(s.cached)
		s.mu.Unlock()
		return values, nil
	}
	s.mu.Unlock()

	doc, err := getTyped[SettingsDoc](ctx, s.store, "settings", "settings")
	if err != nil {
		return nil, err
	}
	values := cloneSettings(settingDefaults)
	if doc != nil {
		for k, v := range doc.Values {
			values[k] = v
		}
	}
	s.mu.Lock()
	s.cached = cloneSettings(values)
	s.expiresAt = time.Now().Add(2 * time.Second)
	s.mu.Unlock()
	return values, nil
}

func (s *SettingsService) Invalidate() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cached = nil
	s.expiresAt = time.Time{}
}

func (s *SettingsService) Update(ctx context.Context, patch map[string]any) (map[string]any, error) {
	current, err := s.Values(ctx)
	if err != nil {
		return nil, err
	}
	next := cloneSettings(current)
	for k, v := range patch {
		next[k] = v
	}
	if err := putTyped(ctx, s.store, "settings", "settings", SettingsDoc{
		ID: "settings", Values: next, UpdatedAt: nowIso(),
	}); err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.cached = cloneSettings(next)
	s.expiresAt = time.Now().Add(2 * time.Second)
	onInvalidate := s.OnInvalidate
	s.mu.Unlock()
	if onInvalidate != nil {
		onInvalidate()
	}
	return next, nil
}

func settingNumber(values map[string]any, key string, fallback float64) float64 {
	switch v := values[key].(type) {
	case float64:
		return v
	case string:
		if parsed, err := strconv.ParseFloat(v, 64); err == nil {
			return parsed
		}
	case bool:
		if v {
			return 1
		}
		return 0
	}
	if def, ok := settingDefaults[key].(float64); ok {
		return def
	}
	return fallback
}

func (s *SettingsService) Number(ctx context.Context, key string) float64 {
	values, err := s.Values(ctx)
	if err != nil {
		if def, ok := settingDefaults[key].(float64); ok {
			return def
		}
		return 0
	}
	return settingNumber(values, key, 0)
}

func settingBoolean(values map[string]any, key string) bool {
	v := values[key]
	return v == true || v == "true"
}

func (s *SettingsService) Boolean(ctx context.Context, key string) bool {
	values, err := s.Values(ctx)
	if err != nil {
		return false
	}
	return settingBoolean(values, key)
}

func settingStringList(values map[string]any, key string) []string {
	raw := values[key]
	var out []string
	switch list := raw.(type) {
	case []any:
		for _, v := range list {
			out = append(out, strings.TrimPrefix(strings.ToLower(stringify(v)), "."))
		}
	case []string:
		for _, v := range list {
			out = append(out, strings.TrimPrefix(strings.ToLower(v), "."))
		}
	case string:
		for _, v := range strings.Split(list, ",") {
			if v = strings.TrimSpace(strings.ToLower(v)); v != "" {
				out = append(out, strings.TrimPrefix(v, "."))
			}
		}
	}
	return out
}

var extensionRe = regexp.MustCompile(`^[a-z0-9]{1,16}$`)

// validateSettingValues는 설정값의 타입·범위를 검사합니다(수정 API와 가져오기 공통).
// 범위 밖 값(세션 TTL 무한, 속도 제한 0=무제한, 업로드 상한 음수 등)을 막습니다.
func validateSettingValues(values map[string]any) error {
	numericRanges := map[string][2]float64{
		"gateway.defaultRateLimitPerMinute": {1, 1000000},
		"gateway.circuitBreakerThreshold":   {1, 1000},
		"gateway.circuitBreakerResetMs":     {100, 3600000},
		"log.retentionDays":                 {0, 3650},
		"upload.maxBytes":                   {1, 1024 * 1024 * 1024},
		"session.ttlMinutes":                {1, 10080},
	}
	for key, value := range values {
		if !isSettingKey(key) {
			return badRequestError("알 수 없는 설정 키입니다: "+key, "")
		}
		if rangeLimit, ok := numericRanges[key]; ok {
			number, isNumber := value.(float64)
			if !isNumber || math.IsNaN(number) || math.IsInf(number, 0) ||
				number != math.Trunc(number) ||
				number < rangeLimit[0] || number > rangeLimit[1] {
				return badRequestError("설정값이 올바르지 않습니다: "+key, "")
			}
			continue
		}
		switch key {
		case "ai.enabled", "gateway.allowPrivateUpstream":
			if _, isBool := value.(bool); !isBool {
				return badRequestError("설정값이 올바르지 않습니다: "+key, "")
			}
		case "upload.allowedExtensions":
			list, isList := value.([]any)
			if !isList || len(list) == 0 || len(list) > 100 {
				return badRequestError("설정값이 올바르지 않습니다: "+key, "")
			}
			for _, item := range list {
				text, isText := item.(string)
				if !isText || !extensionRe.MatchString(
					strings.TrimPrefix(strings.ToLower(strings.TrimSpace(text)), ".")) {
					return badRequestError("설정값이 올바르지 않습니다: "+key, "")
				}
			}
		}
	}
	return nil
}

// clampSettingNumber는 저장된 구값이 범위를 벗어나도 안전한 범위로 제한합니다.
func clampSettingNumber(values map[string]any, key string, fallback, min, max float64) float64 {
	value := settingNumber(values, key, fallback)
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return fallback
	}
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}
