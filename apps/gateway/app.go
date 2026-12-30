// HTTP 서버 구성: 라우팅, CORS, 요청 추적 ID, 공통 오류 형식 { error: { code, message } }.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strings"
	"time"
)

type ApiError struct {
	Status     int
	Code       string
	Message    string
	RetryAfter int
}

func (e *ApiError) Error() string { return e.Message }

type requestContext struct {
	RequestID string
	ClientIP  string
	Protocol  string
	AuthUser  *AuthUser
	Params    map[string]string
}

type handlerFunc func(w http.ResponseWriter, r *http.Request, rc *requestContext) error

type routeEntry struct {
	method   string
	segments []string
	handler  handlerFunc
}

type router struct {
	app    *App
	routes []routeEntry
}

func (rt *router) add(method, pattern string, handler handlerFunc) {
	rt.routes = append(rt.routes, routeEntry{
		method: method, segments: splitPath(pattern), handler: handler,
	})
}

func splitPath(path string) []string {
	trimmed := strings.Trim(path, "/")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

func (rt *router) match(method, path string) (handlerFunc, map[string]string) {
	segments := splitPath(path)
	for _, route := range rt.routes {
		if route.method != method || len(route.segments) != len(segments) {
			continue
		}
		params := map[string]string{}
		matched := true
		for i, segment := range route.segments {
			if strings.HasPrefix(segment, ":") {
				params[segment[1:]] = segments[i]
			} else if segment != segments[i] {
				matched = false
				break
			}
		}
		if matched {
			return route.handler, params
		}
	}
	return nil, nil
}

func (a *App) handler() http.Handler {
	rt := &router{app: a}
	a.registerHealthRoutes(rt)
	a.registerAuthRoutes(rt)
	a.registerResourceRoutes(rt)
	a.registerLogRoutes(rt)
	a.registerAdminRoutes(rt)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.serveHTTP(rt, w, r)
	})
}

func (a *App) serveHTTP(rt *router, w http.ResponseWriter, r *http.Request) {
	a.InFlight.Add(1)
	defer a.InFlight.Add(-1)
	if !isWebSocketUpgrade(r) {
		controller := http.NewResponseController(w)
		if strings.HasPrefix(r.URL.Path, "/api/") {
			_ = controller.SetReadDeadline(time.Now().Add(60 * time.Second))
		} else if strings.HasPrefix(r.URL.Path, "/gw/") && r.Method != http.MethodGet &&
			r.Method != http.MethodHead {
			_ = controller.SetReadDeadline(time.Now().Add(30 * time.Minute))
		}
	}

	rc := &requestContext{
		RequestID: resolveRequestID(r.Header.Get("X-Request-Id")),
		ClientIP:  clientIP(a.Config, r),
		Protocol:  requestProtocol(a.Config, r),
	}
	w.Header().Set("X-Request-Id", rc.RequestID)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if !strings.HasPrefix(r.URL.Path, "/gw/") {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
	}
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/gw/_session" {
		// 토큰·키가 담긴 응답이 중간 캐시/브라우저에 남지 않게 합니다.
		w.Header().Set("Cache-Control", "no-store")
	}
	a.applyCORS(w, r)

	// CORS 프리플라이트는 라우팅보다 먼저 처리합니다(@fastify/cors와 동일).
	if r.Method == http.MethodOptions && r.Header.Get("Origin") != "" &&
		r.Header.Get("Access-Control-Request-Method") != "" {
		a.handlePreflight(w, r)
		return
	}

	// WebSocket upgrade는 프록시 터널로 넘깁니다.
	if isWebSocketUpgrade(r) {
		a.handleWebSocketUpgrade(w, r, rc)
		return
	}

	var err error
	path := r.URL.Path
	switch {
	case path == "/gw/_session" && r.Method == http.MethodPost:
		err = a.handleCreateSession(w, r, rc)
	case strings.HasPrefix(path, "/gw/"):
		err = a.handleProxy(w, r, rc)
	default:
		method := r.Method
		if method == http.MethodHead {
			method = http.MethodGet
		}
		handler, params := rt.match(method, path)
		if len(path) > 1 && strings.HasSuffix(path, "/") {
			handler = nil
		}
		if handler == nil {
			err = &ApiError{Status: 404, Code: "NOT_FOUND", Message: "요청한 경로를 찾을 수 없습니다."}
		} else {
			rc.Params = params
			err = handler(w, r, rc)
		}
	}
	if err != nil {
		a.writeError(w, err)
	}
}

func (a *App) writeError(w http.ResponseWriter, err error) {
	var apiErr *ApiError
	if errors.As(err, &apiErr) {
		if apiErr.RetryAfter > 0 {
			w.Header().Set("Retry-After", itoa(int64(apiErr.RetryAfter)))
		}
		writeJSON(w, apiErr.Status, map[string]any{
			"error": map[string]any{"code": apiErr.Code, "message": apiErr.Message},
		})
		return
	}
	slog.Error("처리되지 않은 오류", "errorType", fmt.Sprintf("%T", err))
	writeJSON(w, 500, map[string]any{
		"error": map[string]any{"code": "INTERNAL_ERROR", "message": "서버 내부 오류가 발생했습니다."},
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	body, err := marshalNoEscape(value)
	if err != nil {
		body = []byte(`{"error":{"code":"INTERNAL_ERROR","message":"서버 내부 오류가 발생했습니다."}}`)
		status = 500
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// --- CORS ---
// 기본은 어떤 오리진도 반사하지 않습니다. CORS_ORIGINS에 콘솔 오리진을 명시하십시오.

func (a *App) corsAllowedOrigin(origin string) (string, bool) {
	if origin == "" || len(a.Config.CORSOrigins) == 0 {
		return "", false
	}
	for _, allowed := range a.Config.CORSOrigins {
		if allowed == "*" {
			return "*", true
		}
		if allowed == origin {
			return origin, true
		}
	}
	return "", false
}

func (a *App) applyCORS(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if origin != "" {
		w.Header().Add("Vary", "Origin")
	}
	allowed, ok := a.corsAllowedOrigin(origin)
	if !ok {
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", allowed)
	// "*"와 불투명 오리진("null": 파일·샌드박스 iframe)은 자격 증명을 허용하지 않습니다.
	if !contains(a.Config.CORSOrigins, "*") && origin != "null" {
		w.Header().Set("Access-Control-Allow-Credentials", "true")
	}
	w.Header().Set("Access-Control-Expose-Headers",
		"x-request-id, x-sunset-duration-ms, x-sunset-encrypted, retry-after, content-disposition")
}

func (a *App) handlePreflight(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if _, ok := a.corsAllowedOrigin(origin); ok {
		w.Header().Set("Access-Control-Allow-Methods",
			"GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS")
		if requested := r.Header.Get("Access-Control-Request-Headers"); requested != "" {
			allowedHeaders := map[string]bool{
				"authorization": true, "content-type": true, "x-api-key": true,
				"x-session-token": true, "x-request-id": true, "traceparent": true,
				"x-sunset-encrypted": true, "x-sunset-encrypt-response": true,
				"x-sunset-content-encoding": true, "x-sunset-encrypted-fields": true,
				"x-client-app": true, "x-client-app-version": true, "x-client-os": true,
				"x-client-os-version": true, "x-client-device": true,
			}
			var filtered []string
			for _, name := range strings.Split(requested, ",") {
				name = strings.TrimSpace(name)
				if allowedHeaders[strings.ToLower(name)] {
					filtered = append(filtered, name)
				}
			}
			if len(filtered) > 0 {
				w.Header().Set("Access-Control-Allow-Headers", strings.Join(filtered, ", "))
			}
			w.Header().Add("Vary", "Access-Control-Request-Headers")
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// --- 관리자 API 인증 + RBAC 가드 ---

// requirePermission은 핸들러를 감싸 인증·권한을 검사합니다.
// mustChangePassword 사용자는 me/change-password 외 모든 관리자 API가 막힙니다.
func (a *App) requirePermission(permission string, next handlerFunc) handlerFunc {
	return func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		token := extractToken(r)
		if token == "" {
			return errUnauthorized("", "")
		}
		claims, err := verifyToken(a.Config, token)
		if err != nil {
			return errUnauthorized("토큰이 만료되었거나 올바르지 않습니다.", "TOKEN_INVALID")
		}
		user, err := getTyped[UserDoc](r.Context(), a.Store, "users", claims.Subject)
		if err != nil {
			return err
		}
		if user == nil || !user.Enabled {
			return errUnauthorized("사용자를 찾을 수 없거나 비활성화되었습니다.", "")
		}
		if claims.TokenVersion != user.TokenVersion {
			return errUnauthorized("토큰이 폐기되었습니다. 다시 로그인하십시오.", "TOKEN_REVOKED")
		}
		roles, err := listTyped[RoleDoc](r.Context(), a.Store, "roles")
		if err != nil {
			return err
		}
		rc.AuthUser = resolveAuthUser(roles, user)
		path := r.URL.Path
		passwordChangeAllowed := path == "/api/auth/me" || path == "/api/auth/change-password"
		if rc.AuthUser.MustChangePassword && !passwordChangeAllowed {
			return forbiddenError("첫 로그인 비밀번호 변경이 필요합니다.", "PASSWORD_CHANGE_REQUIRED")
		}
		if permission != "" && !contains(rc.AuthUser.Permissions, permission) {
			return forbiddenError("필요한 권한이 없습니다: "+permission, "")
		}
		return next(w, r, rc)
	}
}

// --- 본문 읽기 ---

// readAdminBody는 관리자 JSON 본문을 상한 안에서 읽어 map으로 반환합니다.
// 중복 키·뒤따르는 데이터·JSON이 아닌 Content-Type(단순 요청 CSRF)을 거부합니다.
func (a *App) readAdminBody(r *http.Request) (map[string]any, error) {
	limit := a.Config.BodyLimitBytes
	if limit > 5*1024*1024 {
		limit = 5 * 1024 * 1024
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > limit {
		return nil, &ApiError{Status: 413, Code: "BODY_TOO_LARGE", Message: "본문 용량 제한을 초과했습니다."}
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return map[string]any{}, nil
	}
	mediaType, _, mediaErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaErr != nil || (mediaType != "application/json" && !strings.HasSuffix(mediaType, "+json")) {
		return nil, &ApiError{
			Status: 415, Code: "UNSUPPORTED_MEDIA_TYPE",
			Message: "관리자 API 본문은 application/json이어야 합니다.",
		}
	}
	if err := rejectDuplicateJSONKeys(body); err != nil {
		return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
	}
	var parsed map[string]any
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.UseNumber()
	if err := decoder.Decode(&parsed); err != nil {
		return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
	}
	if decoder.More() {
		return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
	}
	if parsed == nil {
		parsed = map[string]any{}
	}
	return parsed, nil
}

// decodeBody는 map 본문을 구조체로 변환합니다(타입 불일치는 검증 오류).
func decodeBody(body map[string]any, target any) error {
	raw, err := marshalNoEscape(body)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	if err := decoder.Decode(target); err != nil {
		return validationError("", "검증 실패")
	}
	return nil
}

// 검증 도우미: zod 스키마와 같은 길이·범위 검사를 합니다.
func checkString(field, value string, min, max int) error {
	length := len([]rune(value))
	if length < min || (max > 0 && length > max) {
		return validationError(field, "길이가 올바르지 않습니다")
	}
	return nil
}

func checkInt(field string, value, min, max int) error {
	if value < min || value > max {
		return validationError(field, "범위가 올바르지 않습니다")
	}
	return nil
}

// buildApp은 저장소·kv를 연결하고(실패 시 메모리 폴백) 시드까지 마친 App을 만듭니다.
func buildApp(ctx context.Context, cfg Config) (*App, error) {
	store, storeFallback := createStore(ctx, cfg)
	kv, kvFallback := createKv(ctx, cfg)
	status := DependencyStatus{
		Store: store.Kind(), StoreConfigured: cfg.DatabaseURL != "", StoreFallback: storeFallback,
		Kv: kv.Kind(), KvConfigured: cfg.RedisURL != "", KvFallback: kvFallback,
	}
	app := newApp(cfg, store, kv, status)
	app.Sync.Start()
	if err := app.seed(ctx); err != nil {
		return nil, err
	}
	app.Snapshot.Invalidate()
	return app, nil
}

func createStore(ctx context.Context, cfg Config) (Store, bool) {
	if cfg.DatabaseURL == "" {
		return NewMemoryStore(), true
	}
	postgres, err := NewPostgresStore(cfg.DatabaseURL)
	if err == nil {
		err = postgres.Init(ctx)
	}
	if err != nil {
		if postgres != nil {
			_ = postgres.Close()
		}
		// DB 연결 실패 시 메모리로 폴백하되 /ready와 대시보드에 정직하게 노출합니다.
		return NewMemoryStore(), true
	}
	return postgres, false
}

func createKv(ctx context.Context, cfg Config) (KvStore, bool) {
	if cfg.RedisURL == "" {
		return NewMemoryKv(), true
	}
	redis, err := NewRedisKv(cfg.RedisURL)
	if err == nil {
		initCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err = redis.Init(initCtx)
		cancel()
	}
	if err != nil {
		if redis != nil {
			_ = redis.Close()
		}
		return NewMemoryKv(), true
	}
	return redis, false
}

func (a *App) close(ctx context.Context) {
	a.Sync.Stop()
	a.flushRequestLogs(ctx)
	_ = a.Sync.Flush(ctx)
	_ = a.Tracer.Flush(ctx)
	a.closeWebSocketTunnels()
	_ = a.Store.Close()
	_ = a.Kv.Close()
}
