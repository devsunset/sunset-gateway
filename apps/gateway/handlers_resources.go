package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// publicRoute: encryptionMode와 requireEncryption을 둘 다 포함하고
// upstreams·cacheTtlSeconds·compressResponse 기본값을 채워 반환합니다.
func (a *App) publicRoute(route *RouteDoc) map[string]any {
	mode := normalizeEncryptionMode(route)
	result := toMap(route)
	result["encryptionMode"] = mode
	result["requireEncryption"] = mode == "required"
	upstreams := routeUpstreams(route)
	upstreamMaps := make([]map[string]any, len(upstreams))
	for i := range upstreams {
		upstreamMaps[i] = toMap(upstreams[i])
	}
	result["upstreams"] = upstreamMaps
	if route.CacheTTLSeconds != nil {
		result["cacheTtlSeconds"] = *route.CacheTTLSeconds
	} else {
		result["cacheTtlSeconds"] = 0
	}
	if route.CompressResponse != nil {
		result["compressResponse"] = *route.CompressResponse
	} else {
		result["compressResponse"] = true
	}
	result["circuitState"] = a.Circuits.label(route.Slug)
	return result
}

// publicRouteFor는 routes:manage가 없는 조회자에게 커스텀 헤더 값을 가립니다.
// 헤더에 업스트림 토큰이 들어갈 수 있기 때문입니다.
func (a *App) publicRouteFor(rc *requestContext, route *RouteDoc) map[string]any {
	result := a.publicRoute(route)
	if rc == nil || rc.AuthUser == nil || contains(rc.AuthUser.Permissions, "routes:manage") {
		return result
	}
	if headers, ok := result["headers"].(map[string]any); ok {
		masked := make(map[string]any, len(headers))
		for name := range headers {
			masked[name] = "••••••••"
		}
		result["headers"] = masked
	}
	return result
}

// publicClient: 키 평문·해시는 절대 포함하지 않고 지문/버전/발급일만 노출합니다.
func publicClient(client *ClientDoc) map[string]any {
	apiKeys := make([]map[string]any, 0, len(client.APIKeys))
	for _, key := range client.APIKeys {
		apiKeys = append(apiKeys, map[string]any{
			"id": key.ID, "prefix": key.Prefix,
			"createdAt": key.CreatedAt, "lastUsedAt": key.LastUsedAt,
		})
	}
	version := 0
	if client.EncryptionKeyVersion != nil {
		version = *client.EncryptionKeyVersion
	} else if client.EncryptionKeyEncrypted != nil {
		version = 1
	}
	return map[string]any{
		"id": client.ID, "name": client.Name, "appId": client.AppID,
		"description": client.Description, "enabled": client.Enabled,
		"allowedRouteSlugs":        client.AllowedRouteSlugs,
		"rateLimitPerMinute":       client.RateLimitPerMinute,
		"apiKeys":                  apiKeys,
		"hasEncryptionKey":         client.EncryptionKeyEncrypted != nil,
		"encryptionKeyVersion":     version,
		"encryptionKeyFingerprint": client.EncryptionKeyFingerprint,
		"encryptionKeyIssuedAt":    client.EncryptionKeyIssuedAt,
		"createdAt":                client.CreatedAt, "updatedAt": client.UpdatedAt,
	}
}

var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-_]{0,63}$`)
var appIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

type upstreamInput struct {
	URL     *string  `json:"url"`
	Weight  *float64 `json:"weight"`
	Enabled *bool    `json:"enabled"`
}

type routeInput struct {
	Slug               *string            `json:"slug"`
	Name               *string            `json:"name"`
	Description        *string            `json:"description"`
	UpstreamURL        *string            `json:"upstreamUrl"`
	Upstreams          *[]upstreamInput   `json:"upstreams"`
	UpstreamPath       *string            `json:"upstreamPath"`
	Methods            *[]string          `json:"methods"`
	AuthRequired       *bool              `json:"authRequired"`
	SessionRequired    *bool              `json:"sessionRequired"`
	RequireEncryption  *bool              `json:"requireEncryption"`
	EncryptionMode     *string            `json:"encryptionMode"`
	CacheTTLSeconds    *float64           `json:"cacheTtlSeconds"`
	CompressResponse   *bool              `json:"compressResponse"`
	RateLimitPerMinute *float64           `json:"rateLimitPerMinute"`
	TimeoutMs          *float64           `json:"timeoutMs"`
	RetryCount         *float64           `json:"retryCount"`
	StripPrefix        *bool              `json:"stripPrefix"`
	Enabled            *bool              `json:"enabled"`
	Tags               *[]string          `json:"tags"`
	Headers            *map[string]string `json:"headers"`
	HealthPath         *string            `json:"healthPath"`
}

func validateRouteInput(input *routeInput, create bool) error {
	if create {
		if input.Slug == nil {
			return validationError("slug", "필수입니다")
		}
		if input.Name == nil {
			return validationError("name", "필수입니다")
		}
		if input.UpstreamURL == nil {
			return validationError("upstreamUrl", "필수입니다")
		}
	}
	if input.Slug != nil && !slugRe.MatchString(*input.Slug) {
		return validationError("slug", "slug는 소문자·숫자·-·_만 허용합니다.")
	}
	if input.Name != nil {
		if err := checkString("name", *input.Name, 1, 120); err != nil {
			return err
		}
	}
	if input.Description != nil {
		if err := checkString("description", *input.Description, 0, 500); err != nil {
			return err
		}
	}
	if input.UpstreamURL != nil {
		if err := checkString("upstreamUrl", *input.UpstreamURL, 1, 500); err != nil {
			return err
		}
	}
	if input.Upstreams != nil {
		if len(*input.Upstreams) > 20 {
			return validationError("upstreams", "최대 20개까지 허용합니다")
		}
		for _, upstream := range *input.Upstreams {
			if upstream.URL == nil {
				return validationError("upstreams.url", "필수입니다")
			}
			if err := checkString("upstreams.url", *upstream.URL, 1, 500); err != nil {
				return err
			}
			if upstream.Weight != nil {
				if !isIntegralNumber(*upstream.Weight) {
					return validationError("upstreams.weight", "정수여야 합니다")
				}
				if err := checkInt("upstreams.weight", int(*upstream.Weight), 1, 1000); err != nil {
					return err
				}
			}
		}
	}
	if input.UpstreamPath != nil {
		if err := checkString("upstreamPath", *input.UpstreamPath, 0, 500); err != nil {
			return err
		}
	}
	if input.Methods != nil {
		if len(*input.Methods) == 0 {
			return validationError("methods", "최소 1개 메서드가 필요합니다")
		}
		for _, method := range *input.Methods {
			if !contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, method) {
				return validationError("methods", "허용되지 않은 메서드입니다")
			}
		}
	}
	if input.EncryptionMode != nil &&
		!contains([]string{"off", "optional", "required"}, *input.EncryptionMode) {
		return validationError("encryptionMode", "허용되지 않은 값입니다")
	}
	for _, check := range []struct {
		field string
		value *float64
		min   int
		max   int
	}{
		{"cacheTtlSeconds", input.CacheTTLSeconds, 0, 86400},
		{"rateLimitPerMinute", input.RateLimitPerMinute, 0, 1000000},
		{"timeoutMs", input.TimeoutMs, 100, 300000},
		{"retryCount", input.RetryCount, 0, 5},
	} {
		if check.value != nil {
			if !isIntegralNumber(*check.value) {
				return validationError(check.field, "정수여야 합니다")
			}
			if err := checkInt(check.field, int(*check.value), check.min, check.max); err != nil {
				return err
			}
		}
	}
	if input.Tags != nil {
		if len(*input.Tags) > 20 {
			return validationError("tags", "최대 20개까지 허용합니다")
		}
		for _, tag := range *input.Tags {
			if err := checkString("tags", tag, 0, 50); err != nil {
				return err
			}
		}
	}
	if input.HealthPath != nil {
		if err := checkString("healthPath", *input.HealthPath, 0, 500); err != nil {
			return err
		}
	}
	return nil
}

func resolveEncryptionMode(input *routeInput, fallback string) string {
	if input.EncryptionMode != nil {
		return *input.EncryptionMode
	}
	if input.RequireEncryption != nil {
		if *input.RequireEncryption {
			return "required"
		}
		return "optional"
	}
	return fallback
}

func applyRouteInput(route *RouteDoc, input *routeInput) {
	if input.Slug != nil {
		route.Slug = *input.Slug
	}
	if input.Name != nil {
		route.Name = *input.Name
	}
	if input.Description != nil {
		route.Description = *input.Description
	}
	if input.UpstreamURL != nil {
		route.UpstreamURL = *input.UpstreamURL
	}
	if input.Upstreams != nil {
		upstreams := make([]UpstreamDoc, len(*input.Upstreams))
		for i, upstream := range *input.Upstreams {
			weight := 1
			if upstream.Weight != nil {
				weight = int(*upstream.Weight)
			}
			enabled := true
			if upstream.Enabled != nil {
				enabled = *upstream.Enabled
			}
			upstreams[i] = UpstreamDoc{URL: *upstream.URL, Weight: weight, Enabled: enabled}
		}
		route.Upstreams = upstreams
	}
	if input.UpstreamPath != nil {
		route.UpstreamPath = *input.UpstreamPath
	}
	if input.Methods != nil {
		route.Methods = append([]string{}, (*input.Methods)...)
	}
	if input.AuthRequired != nil {
		route.AuthRequired = *input.AuthRequired
	}
	if input.SessionRequired != nil {
		route.SessionRequired = *input.SessionRequired
	}
	if input.CacheTTLSeconds != nil {
		route.CacheTTLSeconds = intPtr(int(*input.CacheTTLSeconds))
	}
	if input.CompressResponse != nil {
		route.CompressResponse = boolPtr(*input.CompressResponse)
	}
	if input.RateLimitPerMinute != nil {
		route.RateLimitPerMinute = int(*input.RateLimitPerMinute)
	}
	if input.TimeoutMs != nil {
		route.TimeoutMs = int(*input.TimeoutMs)
	}
	if input.RetryCount != nil {
		route.RetryCount = int(*input.RetryCount)
	}
	if input.StripPrefix != nil {
		route.StripPrefix = *input.StripPrefix
	}
	if input.Enabled != nil {
		route.Enabled = *input.Enabled
	}
	if input.Tags != nil {
		route.Tags = append([]string{}, (*input.Tags)...)
	}
	if input.Headers != nil {
		headers := map[string]string{}
		for k, v := range *input.Headers {
			headers[k] = v
		}
		route.Headers = headers
	}
	if input.HealthPath != nil {
		route.HealthPath = *input.HealthPath
	}
}

func (a *App) validateRouteDoc(ctx context.Context, route *RouteDoc) error {
	if err := validateCustomHeaders(route.Headers); err != nil {
		return badRequestError(err.Error(), "HEADER_FORBIDDEN")
	}
	if !validateUpstreamPath(route.UpstreamPath) || !validateUpstreamPath(route.HealthPath) {
		return badRequestError("업스트림 경로가 올바르지 않습니다.", "UPSTREAM_INVALID")
	}
	if len(route.Methods) == 0 {
		return validationError("methods", "최소 1개 메서드가 필요합니다")
	}
	allowPrivate := a.Settings.Boolean(ctx, "gateway.allowPrivateUpstream")
	for _, upstream := range routeUpstreams(route) {
		if _, err := validateUpstreamURLResolved(ctx, upstream.URL, allowPrivate); err != nil {
			return badRequestError(err.Error(), "UPSTREAM_INVALID")
		}
	}
	return nil
}

type clientInput struct {
	Name               *string   `json:"name"`
	AppID              *string   `json:"appId"`
	Description        *string   `json:"description"`
	Enabled            *bool     `json:"enabled"`
	AllowedRouteSlugs  *[]string `json:"allowedRouteSlugs"`
	RateLimitPerMinute *float64  `json:"rateLimitPerMinute"`
}

func validateClientInput(input *clientInput, create bool) error {
	if create {
		if input.Name == nil {
			return validationError("name", "필수입니다")
		}
		if input.AppID == nil {
			return validationError("appId", "필수입니다")
		}
	}
	if input.Name != nil {
		if err := checkString("name", *input.Name, 1, 120); err != nil {
			return err
		}
	}
	if input.AppID != nil && !appIDRe.MatchString(*input.AppID) {
		return validationError("appId", "형식이 올바르지 않습니다")
	}
	if input.Description != nil {
		if err := checkString("description", *input.Description, 0, 500); err != nil {
			return err
		}
	}
	if input.AllowedRouteSlugs != nil {
		if len(*input.AllowedRouteSlugs) > 100 {
			return validationError("allowedRouteSlugs", "최대 100개까지 허용합니다")
		}
		for _, slug := range *input.AllowedRouteSlugs {
			if !slugRe.MatchString(slug) {
				return validationError("allowedRouteSlugs", "형식이 올바르지 않습니다")
			}
		}
	}
	if input.RateLimitPerMinute != nil {
		if !isIntegralNumber(*input.RateLimitPerMinute) {
			return validationError("rateLimitPerMinute", "정수여야 합니다")
		}
		if err := checkInt("rateLimitPerMinute", int(*input.RateLimitPerMinute), 0, 1000000); err != nil {
			return err
		}
	}
	return nil
}

func applyClientInput(client *ClientDoc, input *clientInput) {
	if input.Name != nil {
		client.Name = *input.Name
	}
	if input.AppID != nil {
		client.AppID = *input.AppID
	}
	if input.Description != nil {
		client.Description = *input.Description
	}
	if input.Enabled != nil {
		client.Enabled = *input.Enabled
	}
	if input.AllowedRouteSlugs != nil {
		client.AllowedRouteSlugs = append([]string{}, (*input.AllowedRouteSlugs)...)
	}
	if input.RateLimitPerMinute != nil {
		client.RateLimitPerMinute = int(*input.RateLimitPerMinute)
	}
}

func (a *App) registerResourceRoutes(rt *router) {
	// ---------- 라우트 ----------
	rt.add(http.MethodGet, "/api/routes",
		a.requirePermission("routes:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			routes, err := listTyped[RouteDoc](r.Context(), a.Store, "routes")
			if err != nil {
				return err
			}
			query := r.URL.Query()
			var items []map[string]any
			for i := range routes {
				route := &routes[i]
				if query.Has("enabled") && route.Enabled != (query.Get("enabled") == "true") {
					continue
				}
				if tag := query.Get("tag"); tag != "" && !contains(route.Tags, tag) {
					continue
				}
				items = append(items, a.publicRouteFor(rc, route))
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(query, "slug"),
				[]string{"slug", "name", "description", "upstreamUrl"}))
			return nil
		}))

	rt.add(http.MethodPost, "/api/routes",
		a.requirePermission("routes:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input routeInput
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := validateRouteInput(&input, true); err != nil {
				return err
			}
			ctx := r.Context()
			routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
			if err != nil {
				return err
			}
			for _, route := range routes {
				if route.Slug == *input.Slug {
					return conflictError("이미 존재하는 slug입니다: " + *input.Slug)
				}
			}
			now := nowIso()
			route := RouteDoc{
				ID: newID(), Description: "", UpstreamPath: "",
				Methods:      []string{"GET", "POST", "PUT", "PATCH", "DELETE"},
				AuthRequired: true, SessionRequired: false,
				CacheTTLSeconds: intPtr(0), CompressResponse: boolPtr(true),
				RateLimitPerMinute: 600, TimeoutMs: 10000, RetryCount: 0,
				StripPrefix: true, Enabled: true, Tags: []string{},
				Headers: map[string]string{}, HealthPath: "/health",
				LastHealthStatus: "unknown", CreatedAt: now, UpdatedAt: now,
			}
			applyRouteInput(&route, &input)
			mode := resolveEncryptionMode(&input, "off")
			route.EncryptionMode = &mode
			route.RequireEncryption = mode == "required"
			if err := a.validateRouteDoc(ctx, &route); err != nil {
				return err
			}
			if err := putTyped(ctx, a.Store, "routes", route.ID, route); err != nil {
				return err
			}
			a.invalidateSnapshot(route.Slug)
			a.audit(ctx, rc, "route.create", "route", &route.ID, "라우트 생성: "+route.Slug)
			writeJSON(w, 201, a.publicRoute(&route))
			return nil
		}))

	rt.add(http.MethodGet, "/api/routes/:id",
		a.requirePermission("routes:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			route, err := getTyped[RouteDoc](r.Context(), a.Store, "routes", rc.Params["id"])
			if err != nil {
				return err
			}
			if route == nil {
				return notFoundError("라우트를 찾을 수 없습니다.")
			}
			writeJSON(w, 200, a.publicRouteFor(rc, route))
			return nil
		}))

	rt.add(http.MethodPut, "/api/routes/:id",
		a.requirePermission("routes:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			existing, err := getTyped[RouteDoc](ctx, a.Store, "routes", id)
			if err != nil {
				return err
			}
			if existing == nil {
				return notFoundError("라우트를 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input routeInput
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := validateRouteInput(&input, false); err != nil {
				return err
			}
			updated := *existing
			applyRouteInput(&updated, &input)
			mode := resolveEncryptionMode(&input, normalizeEncryptionMode(existing))
			updated.EncryptionMode = &mode
			updated.RequireEncryption = mode == "required"
			updated.ID = id
			updated.UpdatedAt = nowIso()
			if err := a.validateRouteDoc(ctx, &updated); err != nil {
				return err
			}
			routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
			if err != nil {
				return err
			}
			for _, route := range routes {
				if route.Slug == updated.Slug && route.ID != id {
					return conflictError("이미 존재하는 slug입니다: " + updated.Slug)
				}
			}
			if err := putTyped(ctx, a.Store, "routes", id, updated); err != nil {
				return err
			}
			a.invalidateSnapshot(updated.Slug)
			if existing.Slug != updated.Slug {
				a.invalidateSnapshot(existing.Slug)
			}
			a.audit(ctx, rc, "route.update", "route", &id, "라우트 수정: "+updated.Slug)
			writeJSON(w, 200, a.publicRoute(&updated))
			return nil
		}))

	rt.add(http.MethodDelete, "/api/routes/:id",
		a.requirePermission("routes:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			existing, err := getTyped[RouteDoc](ctx, a.Store, "routes", id)
			if err != nil {
				return err
			}
			if existing == nil {
				return notFoundError("라우트를 찾을 수 없습니다.")
			}
			if _, err := a.Store.Remove(ctx, "routes", id); err != nil {
				return err
			}
			a.Circuits.removeRoute(existing.Slug)
			a.invalidateSnapshot(existing.Slug)
			a.audit(ctx, rc, "route.delete", "route", &id, "라우트 삭제: "+existing.Slug)
			writeJSON(w, 200, map[string]any{"ok": true})
			return nil
		}))

	rt.add(http.MethodPost, "/api/routes/:id/toggle",
		a.requirePermission("routes:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			route, err := getTyped[RouteDoc](ctx, a.Store, "routes", id)
			if err != nil {
				return err
			}
			if route == nil {
				return notFoundError("라우트를 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			if enabled, ok := body["enabled"].(bool); ok {
				route.Enabled = enabled
			} else {
				route.Enabled = !route.Enabled
			}
			route.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "routes", id, *route); err != nil {
				return err
			}
			a.invalidateSnapshot(route.Slug)
			action := "비활성화"
			if route.Enabled {
				action = "활성화"
			}
			a.audit(ctx, rc, "route.toggle", "route", &id, "라우트 "+action+": "+route.Slug)
			writeJSON(w, 200, a.publicRoute(route))
			return nil
		}))

	rt.add(http.MethodPost, "/api/routes/:id/health-check",
		a.requirePermission("routes:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			route, err := getTyped[RouteDoc](ctx, a.Store, "routes", id)
			if err != nil {
				return err
			}
			if route == nil {
				return notFoundError("라우트를 찾을 수 없습니다.")
			}
			startedAt := time.Now()
			allowPrivate := a.Settings.Boolean(ctx, "gateway.allowPrivateUpstream")
			if !validateUpstreamPath(route.HealthPath) {
				return badRequestError("헬스체크 경로가 올바르지 않습니다.", "UPSTREAM_INVALID")
			}
			healthPath := route.HealthPath
			if !strings.HasPrefix(healthPath, "/") {
				healthPath = "/" + healthPath
			}
			upstreams := routeUpstreams(route)
			results := make([]map[string]any, len(upstreams))
			var wg sync.WaitGroup
			for i, upstream := range upstreams {
				wg.Add(1)
				go func(i int, upstream UpstreamDoc) {
					defer wg.Done()
					upstreamStarted := time.Now()
					ok := false
					var status *int
					var errorMessage *string
					base, err := validateUpstreamURLResolved(ctx, upstream.URL, allowPrivate)
					if err != nil {
						message := "업스트림 URL이 올바르지 않습니다."
						errorMessage = &message
					} else {
						timeout := time.Duration(minInt(maxInt(route.TimeoutMs, 1000), 10000)) * time.Millisecond
						reqCtx, cancel := context.WithTimeout(
							withAllowPrivateUpstream(ctx, allowPrivate), timeout)
						req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodGet,
							base.Scheme+"://"+base.Host+healthPath, nil)
						if reqErr != nil {
							message := "헬스체크 요청을 만들 수 없습니다."
							errorMessage = &message
							cancel()
						} else {
							req.Header.Set("X-Request-Id", rc.RequestID)
							resp, doErr := a.HTTPClient.Do(req)
							if doErr != nil {
								// 내부 주소·포트가 오류 메시지로 새지 않게 일반화합니다.
								message := "업스트림에 연결할 수 없습니다."
								errorMessage = &message
							} else {
								statusValue := resp.StatusCode
								status = &statusValue
								ok = resp.StatusCode < 400
								_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024*1024))
								resp.Body.Close()
							}
							cancel()
						}
					}
					health := "down"
					if ok {
						health = "up"
					}
					a.Circuits.mu.Lock()
					a.Circuits.health[circuitKey(route.Slug, upstream.URL)] = health
					a.Circuits.mu.Unlock()
					results[i] = map[string]any{
						"url": upstream.URL, "weight": upstream.Weight,
						"enabled": upstream.Enabled, "ok": ok, "status": status,
						"durationMs": time.Since(upstreamStarted).Milliseconds(),
						"error":      errorMessage,
					}
				}(i, upstream)
			}
			wg.Wait()
			checkedAt := nowIso()
			anyUp := false
			okCount := 0
			var firstError *string
			updatedUpstreams := make([]UpstreamDoc, len(upstreams))
			for i, upstream := range upstreams {
				ok := results[i]["ok"].(bool)
				if ok {
					okCount++
					if upstream.Enabled {
						anyUp = true
					}
				}
				if firstError == nil {
					firstError, _ = results[i]["error"].(*string)
				}
				health := "down"
				if ok {
					health = "up"
				}
				updatedUpstreams[i] = upstream
				updatedUpstreams[i].LastHealthStatus = &health
				updatedUpstreams[i].LastHealthAt = &checkedAt
			}
			route.Upstreams = updatedUpstreams
			if anyUp {
				route.LastHealthStatus = "up"
			} else {
				route.LastHealthStatus = "down"
			}
			route.LastHealthAt = &checkedAt
			route.UpdatedAt = checkedAt
			if err := putTyped(ctx, a.Store, "routes", id, *route); err != nil {
				return err
			}
			a.invalidateSnapshot(route.Slug)
			healthLabel := "실패"
			if anyUp {
				healthLabel = "정상"
			}
			a.audit(ctx, rc, "route.health-check", "route", &id,
				"헬스체크 "+route.Slug+": "+healthLabel+
					" (업스트림 "+itoa(int64(okCount))+"/"+itoa(int64(len(results)))+")")
			var firstStatus any
			if len(results) > 0 {
				firstStatus = results[0]["status"]
			}
			writeJSON(w, 200, map[string]any{
				"ok": anyUp, "status": firstStatus,
				"durationMs": time.Since(startedAt).Milliseconds(),
				"checkedAt":  checkedAt, "error": firstError,
				"upstreams": results, "route": a.publicRoute(route),
			})
			return nil
		}))

	// ---------- 클라이언트 ----------
	rt.add(http.MethodGet, "/api/clients",
		a.requirePermission("clients:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			clients, err := listTyped[ClientDoc](r.Context(), a.Store, "clients")
			if err != nil {
				return err
			}
			query := r.URL.Query()
			var items []map[string]any
			for i := range clients {
				client := &clients[i]
				if query.Has("enabled") && client.Enabled != (query.Get("enabled") == "true") {
					continue
				}
				items = append(items, publicClient(client))
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(query, "name"),
				[]string{"name", "appId", "description"}))
			return nil
		}))

	rt.add(http.MethodPost, "/api/clients",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input clientInput
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := validateClientInput(&input, true); err != nil {
				return err
			}
			ctx := r.Context()
			clients, err := listTyped[ClientDoc](ctx, a.Store, "clients")
			if err != nil {
				return err
			}
			for _, client := range clients {
				if client.AppID == *input.AppID {
					return conflictError("이미 존재하는 appId입니다: " + *input.AppID)
				}
			}
			now := nowIso()
			client := ClientDoc{
				ID: newID(), Description: "", Enabled: true,
				AllowedRouteSlugs: []string{}, RateLimitPerMinute: 600,
				APIKeys: []APIKeyDoc{}, EncryptionKeyVersion: intPtr(0),
				CreatedAt: now, UpdatedAt: now,
			}
			applyClientInput(&client, &input)
			if err := putTyped(ctx, a.Store, "clients", client.ID, client); err != nil {
				return err
			}
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.create", "client", &client.ID, "클라이언트 생성: "+client.AppID)
			writeJSON(w, 201, publicClient(&client))
			return nil
		}))

	rt.add(http.MethodGet, "/api/clients/:id",
		a.requirePermission("clients:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			client, err := getTyped[ClientDoc](r.Context(), a.Store, "clients", rc.Params["id"])
			if err != nil {
				return err
			}
			if client == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			writeJSON(w, 200, publicClient(client))
			return nil
		}))

	rt.add(http.MethodPut, "/api/clients/:id",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			existing, err := getTyped[ClientDoc](ctx, a.Store, "clients", id)
			if err != nil {
				return err
			}
			if existing == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			body, err := a.readAdminBody(r)
			if err != nil {
				return err
			}
			var input clientInput
			if err := decodeBody(body, &input); err != nil {
				return err
			}
			if err := validateClientInput(&input, false); err != nil {
				return err
			}
			updated := *existing
			applyClientInput(&updated, &input)
			updated.ID = id
			updated.UpdatedAt = nowIso()
			clients, err := listTyped[ClientDoc](ctx, a.Store, "clients")
			if err != nil {
				return err
			}
			for _, client := range clients {
				if client.AppID == updated.AppID && client.ID != id {
					return conflictError("이미 존재하는 appId입니다: " + updated.AppID)
				}
			}
			if err := putTyped(ctx, a.Store, "clients", id, updated); err != nil {
				return err
			}
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.update", "client", &id, "클라이언트 수정: "+updated.AppID)
			writeJSON(w, 200, publicClient(&updated))
			return nil
		}))

	rt.add(http.MethodDelete, "/api/clients/:id",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			existing, err := getTyped[ClientDoc](ctx, a.Store, "clients", id)
			if err != nil {
				return err
			}
			if existing == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			if _, err := a.Store.Remove(ctx, "clients", id); err != nil {
				return err
			}
			a.KeyCache.InvalidateClient(id)
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.delete", "client", &id, "클라이언트 삭제: "+existing.AppID)
			writeJSON(w, 200, map[string]any{"ok": true})
			return nil
		}))

	rt.add(http.MethodPost, "/api/clients/:id/api-keys",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			client, err := getTyped[ClientDoc](ctx, a.Store, "clients", id)
			if err != nil {
				return err
			}
			if client == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			if len(client.APIKeys) >= 20 {
				return conflictError("활성 API 키는 클라이언트당 최대 20개입니다. 사용하지 않는 키를 폐기하십시오.")
			}
			random := make([]byte, 24)
			if _, err := rand.Read(random); err != nil {
				return err
			}
			apiKey := "sg_" + base64.RawURLEncoding.EncodeToString(random)
			keyDoc := APIKeyDoc{
				ID: newID(), Prefix: apiKey[:12], Hash: sha256Hex(apiKey),
				CreatedAt: nowIso(),
			}
			client.APIKeys = append(client.APIKeys, keyDoc)
			client.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "clients", id, *client); err != nil {
				return err
			}
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.api-key.issue", "client", &id,
				"API 키 발급: "+client.AppID+" ("+keyDoc.Prefix+"…)")
			// 평문 키는 이 응답에서 한 번만 반환합니다.
			writeJSON(w, 201, map[string]any{
				"apiKey": apiKey,
				"key": map[string]any{
					"id": keyDoc.ID, "prefix": keyDoc.Prefix,
					"createdAt": keyDoc.CreatedAt, "lastUsedAt": nil,
				},
				"client": publicClient(client),
			})
			return nil
		}))

	rt.add(http.MethodDelete, "/api/clients/:id/api-keys/:keyId",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id, keyID := rc.Params["id"], rc.Params["keyId"]
			client, err := getTyped[ClientDoc](ctx, a.Store, "clients", id)
			if err != nil {
				return err
			}
			if client == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			before := len(client.APIKeys)
			kept := client.APIKeys[:0]
			for _, key := range client.APIKeys {
				if key.ID != keyID {
					kept = append(kept, key)
				}
			}
			client.APIKeys = kept
			if len(client.APIKeys) == before {
				return notFoundError("API 키를 찾을 수 없습니다.")
			}
			client.UpdatedAt = nowIso()
			if err := putTyped(ctx, a.Store, "clients", id, *client); err != nil {
				return err
			}
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.api-key.revoke", "client", &id, "API 키 폐기: "+client.AppID)
			writeJSON(w, 200, map[string]any{"ok": true, "client": publicClient(client)})
			return nil
		}))

	rt.add(http.MethodPost, "/api/clients/:id/encryption-key",
		a.requirePermission("clients:manage", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			id := rc.Params["id"]
			client, err := getTyped[ClientDoc](ctx, a.Store, "clients", id)
			if err != nil {
				return err
			}
			if client == nil {
				return notFoundError("클라이언트를 찾을 수 없습니다.")
			}
			keyBytes := make([]byte, 32)
			if _, err := rand.Read(keyBytes); err != nil {
				return err
			}
			encryptionKey := base64.StdEncoding.EncodeToString(keyBytes)
			encrypted, err := encryptAtRestForClient(encryptionKey, a.Config.JWTSecret, id)
			if err != nil {
				return err
			}
			// Node판과 같은 세대 계산: 버전이 없으면 (암호화 키 존재=1)+1로 시작합니다.
			version := 1
			if client.EncryptionKeyVersion != nil {
				version = *client.EncryptionKeyVersion
			}
			client.EncryptionKeyEncrypted = &encrypted
			client.EncryptionKeyVersion = intPtr(version + 1)
			client.EncryptionKeyFingerprint = strPtr(keyFingerprint(keyBytes))
			now := nowIso()
			client.EncryptionKeyIssuedAt = &now
			client.UpdatedAt = now
			if err := putTyped(ctx, a.Store, "clients", id, *client); err != nil {
				return err
			}
			// 키 교체 즉시 옛 키 캐시를 무효화합니다.
			a.KeyCache.InvalidateClient(id)
			a.invalidateSnapshot("")
			a.audit(ctx, rc, "client.encryption-key.issue", "client", &id,
				"암호화 키 발급: "+client.AppID+" (v"+itoa(int64(*client.EncryptionKeyVersion))+
					", 지문 "+*client.EncryptionKeyFingerprint+")")
			// 평문 암호화 키는 이 응답에서 한 번만 반환합니다.
			writeJSON(w, 201, map[string]any{
				"encryptionKey":            encryptionKey,
				"hasEncryptionKey":         true,
				"encryptionKeyVersion":     *client.EncryptionKeyVersion,
				"encryptionKeyFingerprint": *client.EncryptionKeyFingerprint,
				"encryptionKeyIssuedAt":    *client.EncryptionKeyIssuedAt,
				"client":                   publicClient(client),
			})
			return nil
		}))
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
