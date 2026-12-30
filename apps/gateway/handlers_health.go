package main

import (
	"crypto/subtle"
	"math"
	"net/http"
	"sort"
	"time"
)

func isLoopback(ip string) bool {
	return ip == "127.0.0.1" || ip == "::1" || ip == "::ffff:127.0.0.1"
}

func (a *App) registerHealthRoutes(rt *router) {
	rt.add(http.MethodGet, "/health", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		writeJSON(w, 200, map[string]any{
			"status": "ok", "service": "sunset-gateway", "timestamp": nowIso(),
		})
		return nil
	})

	rt.add(http.MethodGet, "/ready", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		kvAlive := a.Kv.Ping(r.Context())
		degraded := a.Status.StoreFallback || a.Status.KvFallback || !kvAlive
		// 구성한 의존성(DB/Redis)이 폴백·사망 상태면 503, 구성 자체가 없는
		// 개발 모드는 degraded로 알리되 트래픽은 받습니다.
		configuredDown := (a.Status.StoreConfigured && a.Status.StoreFallback) ||
			(a.Status.KvConfigured && (a.Status.KvFallback || !kvAlive))
		status := 200
		if configuredDown {
			status = 503
		}
		state := "ok"
		if degraded {
			state = "degraded"
		}
		warnings := []string{}
		if a.Config.JWTSecret == "sunset-gateway-dev-secret-change-me" {
			warnings = append(warnings, "JWT_SECRET이 개발용 기본값입니다. 운영에서는 반드시 교체하십시오.")
		}
		if a.Status.StoreFallback {
			warnings = append(warnings, "DATABASE_URL이 없거나 연결에 실패해 메모리 저장소를 사용 중입니다. 재시작 시 데이터가 사라집니다.")
		}
		if a.Status.KvFallback {
			warnings = append(warnings, "REDIS_URL이 없거나 연결에 실패해 메모리 폴백을 사용 중입니다(속도 제한·세션은 단일 인스턴스 기준).")
		}
		if !isLoopback(remoteIP(r)) {
			// 외부에는 준비 여부만 알리고 의존성 구성·경고는 노출하지 않습니다.
			writeJSON(w, status, map[string]any{
				"status": state, "ready": !configuredDown, "timestamp": nowIso(),
			})
			return nil
		}
		writeJSON(w, status, map[string]any{
			"status": state, "ready": !configuredDown, "timestamp": nowIso(),
			"dependencies": map[string]any{
				"database": map[string]any{
					"kind": a.Status.Store, "configured": a.Status.StoreConfigured,
					"fallback": a.Status.StoreFallback,
				},
				"redis": map[string]any{
					"kind": a.Status.Kv, "configured": a.Status.KvConfigured,
					"fallback": a.Status.KvFallback, "alive": kvAlive,
				},
			},
			"warnings": warnings,
		})
		return nil
	})

	// Prometheus 메트릭. METRICS_TOKEN이 설정되면 인증 필수,
	// 설정되지 않으면 루프백(내부)에서만 접근 가능합니다.
	rt.add(http.MethodGet, "/metrics", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
		if a.Config.MetricsToken != "" {
			token := ""
			if auth := r.Header.Get("Authorization"); len(auth) > 7 && auth[:7] == "Bearer " {
				token = auth[7:]
			} else {
				token = r.Header.Get("X-Metrics-Token")
			}
			if subtle.ConstantTimeCompare([]byte(token), []byte(a.Config.MetricsToken)) != 1 {
				writeJSON(w, 401, map[string]any{
					"error": map[string]any{"code": "UNAUTHORIZED", "message": "메트릭 토큰이 필요합니다."},
				})
				return nil
			}
		} else if !isLoopback(remoteIP(r)) {
			// X-Forwarded-For 위조로 루프백인 척할 수 없게 실제 접속 주소를 봅니다.
			writeJSON(w, 403, map[string]any{
				"error": map[string]any{
					"code":    "FORBIDDEN",
					"message": "메트릭은 내부 전용입니다. METRICS_TOKEN을 설정하십시오.",
				},
			})
			return nil
		}
		routes, err := listTyped[RouteDoc](r.Context(), a.Store, "routes")
		if err != nil {
			return err
		}
		circuitsOpen := 0
		for _, route := range routes {
			if a.Circuits.label(route.Slug) == "open" {
				circuitsOpen++
			}
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.WriteHeader(200)
		_, _ = w.Write([]byte(a.Metrics.Render(metricsExtra{
			CircuitsOpen: circuitsOpen, Status: a.Status,
			LogQueueDepth:        a.LogQueue.Depth(),
			ResponseCacheEntries: a.ResponseCache.Size(),
			KeyCacheEntries:      a.KeyCache.Size(),
		})))
		return nil
	})

	rt.add(http.MethodGet, "/api/dashboard/summary",
		a.requirePermission("dashboard:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			a.flushRequestLogs(ctx)
			routes, err := listTyped[RouteDoc](ctx, a.Store, "routes")
			if err != nil {
				return err
			}
			clients, err := listTyped[ClientDoc](ctx, a.Store, "clients")
			if err != nil {
				return err
			}
			users, err := listTyped[UserDoc](ctx, a.Store, "users")
			if err != nil {
				return err
			}
			logRaws, err := a.Store.List(ctx, "requestLogs")
			if err != nil {
				return err
			}
			logs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
			if err != nil {
				return err
			}
			since := time.Now().Add(-24 * time.Hour)
			var recent []RequestLogDoc
			for _, log := range logs {
				if createdAt, err := time.Parse(time.RFC3339Nano, log.CreatedAt); err == nil && !createdAt.Before(since) {
					recent = append(recent, log)
				}
			}
			errorsCount := 0
			var durationSum int64
			for _, log := range recent {
				if log.StatusCode >= 400 {
					errorsCount++
				}
				durationSum += log.DurationMs
			}
			avgDuration := 0
			if len(recent) > 0 {
				avgDuration = int(math.Round(float64(durationSum) / float64(len(recent))))
			}
			countBy := func(key func(RequestLogDoc) string) []map[string]any {
				counts := map[string]int{}
				for _, log := range recent {
					counts[key(log)]++
				}
				items := make([]map[string]any, 0, len(counts))
				for name, count := range counts {
					items = append(items, map[string]any{"name": name, "count": count})
				}
				sort.Slice(items, func(i, j int) bool {
					if items[i]["count"] != items[j]["count"] {
						return items[i]["count"].(int) > items[j]["count"].(int)
					}
					return items[i]["name"].(string) < items[j]["name"].(string)
				})
				if len(items) > 5 {
					items = items[:5]
				}
				return items
			}
			recentLogMaps := make([]map[string]any, 0, len(logRaws))
			for _, raw := range logRaws {
				recentLogMaps = append(recentLogMaps, rawToMap(raw))
			}
			sort.SliceStable(recentLogMaps, func(i, j int) bool {
				return stringify(recentLogMaps[i]["createdAt"]) > stringify(recentLogMaps[j]["createdAt"])
			})
			if len(recentLogMaps) > 10 {
				recentLogMaps = recentLogMaps[:10]
			}
			enabledRoutes, enabledClients := 0, 0
			for _, route := range routes {
				if route.Enabled {
					enabledRoutes++
				}
			}
			for _, client := range clients {
				if client.Enabled {
					enabledClients++
				}
			}
			circuits := make([]map[string]any, 0, len(routes))
			for _, route := range routes {
				circuits = append(circuits, map[string]any{
					"slug": route.Slug, "state": a.Circuits.label(route.Slug),
				})
			}
			errorRate := float64(0)
			if len(recent) > 0 {
				errorRate = math.Round(float64(errorsCount)/float64(len(recent))*1000) / 10
			}
			writeJSON(w, 200, map[string]any{
				"routes":           map[string]any{"total": len(routes), "enabled": enabledRoutes},
				"clients":          map[string]any{"total": len(clients), "enabled": enabledClients},
				"users":            map[string]any{"total": len(users)},
				"requests24h":      len(recent),
				"errors24h":        errorsCount,
				"errorRate24h":     errorRate,
				"avgDurationMs24h": avgDuration,
				"topRoutes":        countBy(func(log RequestLogDoc) string { return log.RouteSlug }),
				"topClients": countBy(func(log RequestLogDoc) string {
					if log.ClientAppID == nil {
						return "(익명)"
					}
					return *log.ClientAppID
				}),
				"recentLogs": recentLogMaps,
				"circuits":   circuits,
				"system": map[string]any{
					"store": a.Status.Store, "storeFallback": a.Status.StoreFallback,
					"kv": a.Status.Kv, "kvFallback": a.Status.KvFallback,
					"uptimeSeconds":        int64(time.Since(a.Metrics.StartedAt).Seconds()),
					"logQueueDepth":        a.LogQueue.Depth(),
					"logDropped":           a.LogQueue.DroppedCount(),
					"responseCacheEntries": a.ResponseCache.Size(),
					"keyCacheEntries":      a.KeyCache.Size(),
				},
			})
			return nil
		}))
}
