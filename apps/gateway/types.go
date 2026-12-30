// SUNSET GATEWAY 도메인 타입. 저장 문서와 API 응답의 기준 형태입니다.
// Node판 apps/gateway/src/types.ts와 같은 JSON 필드명을 씁니다.
package main

import (
	"bytes"
	"encoding/json"
	"math"
)

type RoleDoc struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Permissions []string `json:"permissions"`
	System      bool     `json:"system"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
}

type UserDoc struct {
	ID                 string   `json:"id"`
	Username           string   `json:"username"`
	DisplayName        string   `json:"displayName"`
	PasswordHash       string   `json:"passwordHash"`
	RoleIDs            []string `json:"roleIds"`
	Enabled            bool     `json:"enabled"`
	MustChangePassword bool     `json:"mustChangePassword"`
	// TokenVersion: 비밀번호 변경·초기화·로그아웃 시 증가해 기존 JWT를 폐기합니다.
	TokenVersion int     `json:"tokenVersion,omitempty"`
	LastLoginAt  *string `json:"lastLoginAt"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type UpstreamDoc struct {
	URL              string  `json:"url"`
	Weight           int     `json:"weight"`
	Enabled          bool    `json:"enabled"`
	LastHealthStatus *string `json:"lastHealthStatus"`
	LastHealthAt     *string `json:"lastHealthAt"`
}

// 저장 문서에 enabled가 없으면 Node판(routeUpstreams)처럼 true로 취급합니다.
func (u *UpstreamDoc) UnmarshalJSON(data []byte) error {
	var raw struct {
		URL              string  `json:"url"`
		Weight           float64 `json:"weight"`
		Enabled          *bool   `json:"enabled"`
		LastHealthStatus *string `json:"lastHealthStatus"`
		LastHealthAt     *string `json:"lastHealthAt"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	u.URL = raw.URL
	u.Weight = int(raw.Weight)
	u.Enabled = raw.Enabled == nil || *raw.Enabled
	u.LastHealthStatus = raw.LastHealthStatus
	u.LastHealthAt = raw.LastHealthAt
	return nil
}

type RouteDoc struct {
	ID                 string            `json:"id"`
	Slug               string            `json:"slug"`
	Name               string            `json:"name"`
	Description        string            `json:"description"`
	UpstreamURL        string            `json:"upstreamUrl"`
	Upstreams          []UpstreamDoc     `json:"upstreams,omitempty"`
	UpstreamPath       string            `json:"upstreamPath"`
	Methods            []string          `json:"methods"`
	AuthRequired       bool              `json:"authRequired"`
	SessionRequired    bool              `json:"sessionRequired"`
	RequireEncryption  bool              `json:"requireEncryption"`
	EncryptionMode     *string           `json:"encryptionMode,omitempty"`
	CacheTTLSeconds    *int              `json:"cacheTtlSeconds,omitempty"`
	CompressResponse   *bool             `json:"compressResponse,omitempty"`
	RateLimitPerMinute int               `json:"rateLimitPerMinute"`
	TimeoutMs          int               `json:"timeoutMs"`
	RetryCount         int               `json:"retryCount"`
	StripPrefix        bool              `json:"stripPrefix"`
	Enabled            bool              `json:"enabled"`
	Tags               []string          `json:"tags"`
	Headers            map[string]string `json:"headers"`
	HealthPath         string            `json:"healthPath"`
	LastHealthStatus   string            `json:"lastHealthStatus"`
	LastHealthAt       *string           `json:"lastHealthAt"`
	CreatedAt          string            `json:"createdAt"`
	UpdatedAt          string            `json:"updatedAt"`
	// 가져오기 등에서 들어온 알 수 없는 필드를 Node판처럼 보존합니다.
	Extra map[string]json.RawMessage `json:"-"`
}

var routeKnownFields = map[string]bool{
	"id": true, "slug": true, "name": true, "description": true, "upstreamUrl": true,
	"upstreams": true, "upstreamPath": true, "methods": true, "authRequired": true,
	"sessionRequired": true, "requireEncryption": true, "encryptionMode": true,
	"cacheTtlSeconds": true, "compressResponse": true, "rateLimitPerMinute": true,
	"timeoutMs": true, "retryCount": true, "stripPrefix": true, "enabled": true,
	"tags": true, "headers": true, "healthPath": true, "lastHealthStatus": true,
	"lastHealthAt": true, "createdAt": true, "updatedAt": true,
}

func (r *RouteDoc) UnmarshalJSON(data []byte) error {
	type alias RouteDoc
	aux := (*alias)(r)
	if err := json.Unmarshal(data, aux); err != nil {
		return err
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	r.Extra = nil
	for key, value := range raw {
		if !routeKnownFields[key] {
			if r.Extra == nil {
				r.Extra = map[string]json.RawMessage{}
			}
			r.Extra[key] = value
		}
	}
	return nil
}

func (r RouteDoc) MarshalJSON() ([]byte, error) {
	type alias RouteDoc
	base, err := json.Marshal((*alias)(&r))
	if err != nil {
		return nil, err
	}
	if len(r.Extra) == 0 {
		return base, nil
	}
	var merged map[string]json.RawMessage
	if err := json.Unmarshal(base, &merged); err != nil {
		return nil, err
	}
	for key, value := range r.Extra {
		if !routeKnownFields[key] {
			merged[key] = value
		}
	}
	return marshalNoEscape(merged)
}

// normalizeEncryptionMode: 구문서는 requireEncryption true→required, false→optional.
func normalizeEncryptionMode(r *RouteDoc) string {
	if r.EncryptionMode != nil {
		switch *r.EncryptionMode {
		case "off", "optional", "required":
			return *r.EncryptionMode
		}
	}
	if r.RequireEncryption {
		return "required"
	}
	return "optional"
}

// routeUpstreams: upstreams가 없거나 비어 있으면 upstreamUrl 단일입니다.
func routeUpstreams(r *RouteDoc) []UpstreamDoc {
	if len(r.Upstreams) > 0 {
		out := make([]UpstreamDoc, len(r.Upstreams))
		for i, up := range r.Upstreams {
			weight := up.Weight
			if weight < 1 {
				weight = 1
			}
			// Node판은 enabled !== false 로 정규화합니다. 저장 문서에 enabled가
			// 없으면 false로 읽히므로, 원본 존재 여부는 upstreamEnabled로 보정합니다.
			out[i] = UpstreamDoc{
				URL: up.URL, Weight: weight, Enabled: up.Enabled,
				LastHealthStatus: up.LastHealthStatus, LastHealthAt: up.LastHealthAt,
			}
			if out[i].LastHealthStatus == nil {
				s := "unknown"
				out[i].LastHealthStatus = &s
			}
		}
		return out
	}
	unknown := "unknown"
	return []UpstreamDoc{{URL: r.UpstreamURL, Weight: 1, Enabled: true, LastHealthStatus: &unknown}}
}

type APIKeyDoc struct {
	ID         string  `json:"id"`
	Prefix     string  `json:"prefix"`
	Hash       string  `json:"hash"`
	CreatedAt  string  `json:"createdAt"`
	LastUsedAt *string `json:"lastUsedAt"`
}

type ClientDoc struct {
	ID                       string      `json:"id"`
	Name                     string      `json:"name"`
	AppID                    string      `json:"appId"`
	Description              string      `json:"description"`
	Enabled                  bool        `json:"enabled"`
	AllowedRouteSlugs        []string    `json:"allowedRouteSlugs"`
	RateLimitPerMinute       int         `json:"rateLimitPerMinute"`
	APIKeys                  []APIKeyDoc `json:"apiKeys"`
	EncryptionKeyEncrypted   *string     `json:"encryptionKeyEncrypted"`
	EncryptionKeyVersion     *int        `json:"encryptionKeyVersion,omitempty"`
	EncryptionKeyFingerprint *string     `json:"encryptionKeyFingerprint,omitempty"`
	EncryptionKeyIssuedAt    *string     `json:"encryptionKeyIssuedAt,omitempty"`
	CreatedAt                string      `json:"createdAt"`
	UpdatedAt                string      `json:"updatedAt"`
}

type RequestLogDoc struct {
	ID                string  `json:"id"`
	RequestID         string  `json:"requestId"`
	CreatedAt         string  `json:"createdAt"`
	RouteID           *string `json:"routeId"`
	RouteSlug         string  `json:"routeSlug"`
	ClientID          *string `json:"clientId"`
	ClientAppID       *string `json:"clientAppId"`
	Method            string  `json:"method"`
	Path              string  `json:"path"`
	StatusCode        int     `json:"statusCode"`
	DurationMs        int64   `json:"durationMs"`
	TransferType      string  `json:"transferType"`
	Encrypted         bool    `json:"encrypted"`
	EncryptionVersion string  `json:"encryptionVersion,omitempty"`
	TraceID           *string `json:"traceId,omitempty"`
	UpstreamURL       *string `json:"upstreamUrl,omitempty"`
	CacheHit          *bool   `json:"cacheHit,omitempty"`
	Protocol          string  `json:"protocol"`
	ClientApp         *string `json:"clientApp"`
	ClientAppVersion  *string `json:"clientAppVersion"`
	ClientOS          *string `json:"clientOs"`
	ClientOSVersion   *string `json:"clientOsVersion"`
	ClientDevice      *string `json:"clientDevice"`
	IP                string  `json:"ip"`
	UserAgent         *string `json:"userAgent"`
	Error             *string `json:"error"`
}

type AuditLogDoc struct {
	ID         string  `json:"id"`
	CreatedAt  string  `json:"createdAt"`
	Actor      string  `json:"actor"`
	Action     string  `json:"action"`
	Resource   string  `json:"resource"`
	ResourceID *string `json:"resourceId"`
	Detail     string  `json:"detail"`
	IP         *string `json:"ip"`
	RequestID  *string `json:"requestId"`
	PrevHash   string  `json:"prevHash,omitempty"`
	Hash       string  `json:"hash,omitempty"`
}

type SuggestionAction struct {
	Kind  string   `json:"kind"`
	Value *float64 `json:"value"`
}

type SuggestionDoc struct {
	ID          string           `json:"id"`
	CreatedAt   string           `json:"createdAt"`
	UpdatedAt   string           `json:"updatedAt"`
	Source      string           `json:"source"`
	Type        string           `json:"type"`
	Title       string           `json:"title"`
	Description string           `json:"description"`
	Severity    string           `json:"severity"`
	RouteSlug   *string          `json:"routeSlug"`
	Action      SuggestionAction `json:"action"`
	Status      string           `json:"status"`
	DecidedBy   *string          `json:"decidedBy"`
	DecidedAt   *string          `json:"decidedAt"`
}

type SettingsDoc struct {
	ID        string         `json:"id"`
	Values    map[string]any `json:"values"`
	UpdatedAt string         `json:"updatedAt"`
}

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }
func intPtr(i int) *int       { return &i }

func marshalNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// JSON 숫자를 float64로 읽은 설정값 등에서 정수 여부를 확인합니다.
func isIntegralNumber(v any) bool {
	f, ok := v.(float64)
	return ok && !math.IsNaN(f) && !math.IsInf(f, 0) && f == math.Trunc(f)
}
