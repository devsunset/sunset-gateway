package main

import (
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

func filterLogs(logs []RequestLogDoc, query url.Values) []RequestLogDoc {
	result := logs
	str := func(names ...string) string {
		for _, name := range names {
			if value := query.Get(name); value != "" {
				return value
			}
		}
		return ""
	}
	if routeSlug := str("routeSlug", "route"); routeSlug != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.RouteSlug == routeSlug })
	}
	if clientAppID := str("clientAppId", "client"); clientAppID != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool {
			return log.ClientAppID != nil && *log.ClientAppID == clientAppID
		})
	}
	if method := str("method"); method != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool {
			return log.Method == strings.ToUpper(method)
		})
	}
	if transferType := str("transferType"); transferType != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.TransferType == transferType })
	}
	if status := str("statusCode", "status"); status != "" {
		if strings.HasSuffix(status, "xx") && len(status) >= 1 {
			base, _ := strconv.Atoi(status[:1])
			base *= 100
			result = filterSlice(result, func(log RequestLogDoc) bool {
				return log.StatusCode >= base && log.StatusCode < base+100
			})
		} else {
			code, _ := strconv.Atoi(status)
			result = filterSlice(result, func(log RequestLogDoc) bool { return log.StatusCode == code })
		}
	}
	if query.Has("encrypted") {
		encrypted := query.Get("encrypted") == "true"
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.Encrypted == encrypted })
	}
	if from := str("from"); from != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.CreatedAt >= from })
	}
	if to := str("to"); to != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.CreatedAt <= to })
	}
	if requestID := str("requestId"); requestID != "" {
		result = filterSlice(result, func(log RequestLogDoc) bool { return log.RequestID == requestID })
	}
	return result
}

func filterSlice[T any](items []T, keep func(T) bool) []T {
	var out []T
	for _, item := range items {
		if keep(item) {
			out = append(out, item)
		}
	}
	return out
}

func breakdown(logs []RequestLogDoc, key func(RequestLogDoc) string) []map[string]any {
	type entry struct {
		count, errors int
		totalDuration int64
	}
	entries := map[string]*entry{}
	for _, log := range logs {
		name := key(log)
		e := entries[name]
		if e == nil {
			e = &entry{}
			entries[name] = e
		}
		e.count++
		if log.StatusCode >= 400 {
			e.errors++
		}
		e.totalDuration += log.DurationMs
	}
	out := make([]map[string]any, 0, len(entries))
	for name, e := range entries {
		avg := 0
		if e.count > 0 {
			avg = int(math.Round(float64(e.totalDuration) / float64(e.count)))
		}
		out = append(out, map[string]any{
			"key": name, "count": e.count, "errors": e.errors, "avgDurationMs": avg,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i]["count"] != out[j]["count"] {
			return out[i]["count"].(int) > out[j]["count"].(int)
		}
		return out[i]["key"].(string) < out[j]["key"].(string)
	})
	return out
}

func logMaps(logs []RequestLogDoc) []map[string]any {
	out := make([]map[string]any, len(logs))
	for i := range logs {
		out[i] = toMap(logs[i])
	}
	return out
}

func (a *App) registerLogRoutes(rt *router) {
	rt.add(http.MethodGet, "/api/logs",
		a.requirePermission("logs:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			ctx := r.Context()
			a.flushRequestLogs(ctx)
			logs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
			if err != nil {
				return err
			}
			filtered := filterLogs(logs, r.URL.Query())
			writeJSON(w, 200, paginate(logMaps(filtered),
				parsePageQuery(r.URL.Query(), "createdAt"),
				[]string{"routeSlug", "clientAppId", "path", "requestId", "clientOs", "clientApp", "error"}))
			return nil
		}))

	// 로그 내보내기: format=csv|json, 목록과 같은 필터를 적용합니다.
	rt.add(http.MethodGet, "/api/logs/export",
		a.requirePermission("logs:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			query := r.URL.Query()
			format := strings.ToLower(query.Get("format"))
			if format == "" {
				format = "json"
			}
			if format != "csv" && format != "json" {
				return badRequestError("format은 csv 또는 json이어야 합니다.", "VALIDATION_ERROR")
			}
			ctx := r.Context()
			a.flushRequestLogs(ctx)
			logs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
			if err != nil {
				return err
			}
			filtered := filterLogs(logs, query)
			sort.SliceStable(filtered, func(i, j int) bool {
				return filtered[i].CreatedAt > filtered[j].CreatedAt
			})
			if len(filtered) > 10000 {
				filtered = filtered[:10000]
			}
			stamp := time.Now().UTC().Format("2006-01-02")
			if format == "json" {
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.Header().Set("Content-Disposition",
					`attachment; filename="sunset-logs-`+stamp+`.json"`)
				body, err := marshalNoEscape(map[string]any{
					"exportedAt": nowIso(), "total": len(filtered), "items": filtered,
				})
				if err != nil {
					return err
				}
				w.WriteHeader(200)
				_, _ = w.Write(body)
				return nil
			}
			columns := []string{
				"createdAt", "requestId", "routeSlug", "clientAppId", "method", "path",
				"statusCode", "durationMs", "transferType", "encrypted", "encryptionVersion",
				"protocol", "ip", "error",
			}
			escape := func(value any) string {
				if value == nil {
					return ""
				}
				text := stringify(value)
				if len(text) > 0 && strings.ContainsRune("=+-@\t\r", rune(text[0])) {
					text = "'" + text
				}
				if strings.ContainsAny(text, "\",\n\r") {
					return `"` + strings.ReplaceAll(text, `"`, `""`) + `"`
				}
				return text
			}
			lines := []string{strings.Join(columns, ",")}
			for _, log := range filtered {
				m := toMap(log)
				cells := make([]string, len(columns))
				for i, column := range columns {
					cells[i] = escape(m[column])
				}
				lines = append(lines, strings.Join(cells, ","))
			}
			w.Header().Set("Content-Type", "text/csv; charset=utf-8")
			w.Header().Set("Content-Disposition",
				`attachment; filename="sunset-logs-`+stamp+`.csv"`)
			w.WriteHeader(200)
			_, _ = w.Write([]byte(strings.Join(lines, "\n")))
			return nil
		}))

	rt.add(http.MethodGet, "/api/logs/:id",
		a.requirePermission("logs:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			raw, err := a.Store.Get(r.Context(), "requestLogs", rc.Params["id"])
			if err != nil {
				return err
			}
			if raw == nil {
				return notFoundError("로그를 찾을 수 없습니다.")
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(200)
			_, _ = w.Write(raw)
			return nil
		}))

	rt.add(http.MethodGet, "/api/audit-logs",
		a.requirePermission("logs:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			raws, err := a.Store.List(r.Context(), "auditLogs")
			if err != nil {
				return err
			}
			query := r.URL.Query()
			var items []map[string]any
			for _, raw := range raws {
				m := rawToMap(raw)
				if action := query.Get("action"); action != "" && m["action"] != action {
					continue
				}
				if actor := query.Get("actor"); actor != "" && m["actor"] != actor {
					continue
				}
				if resource := query.Get("resource"); resource != "" && m["resource"] != resource {
					continue
				}
				items = append(items, m)
			}
			writeJSON(w, 200, paginate(items, parsePageQuery(query, "createdAt"),
				[]string{"actor", "action", "resource", "detail", "requestId"}))
			return nil
		}))

	rt.add(http.MethodGet, "/api/monitoring/timeseries",
		a.requirePermission("monitoring:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			hours := parseHours(r.URL.Query().Get("hours"))
			bucketMs := int64(60 * 60 * 1000)
			if hours > 48 {
				bucketMs = 24 * 60 * 60 * 1000
			}
			nowMs := time.Now().UnixMilli()
			start := (nowMs - int64(hours)*60*60*1000) / bucketMs * bucketMs
			ctx := r.Context()
			a.flushRequestLogs(ctx)
			logs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
			if err != nil {
				return err
			}
			type bucket struct {
				count, errors int
				totalDuration int64
			}
			buckets := map[int64]*bucket{}
			var order []int64
			for t := start; t <= nowMs; t += bucketMs {
				buckets[t] = &bucket{}
				order = append(order, t)
			}
			for _, log := range logs {
				createdAt, err := time.Parse(time.RFC3339Nano, log.CreatedAt)
				if err != nil || createdAt.UnixMilli() < start {
					continue
				}
				bucketTime := createdAt.UnixMilli() / bucketMs * bucketMs
				b := buckets[bucketTime]
				if b == nil {
					continue
				}
				b.count++
				if log.StatusCode >= 400 {
					b.errors++
				}
				b.totalDuration += log.DurationMs
			}
			items := make([]map[string]any, 0, len(order))
			for _, t := range order {
				b := buckets[t]
				avg := 0
				if b.count > 0 {
					avg = int(math.Round(float64(b.totalDuration) / float64(b.count)))
				}
				items = append(items, map[string]any{
					"timestamp": isoOf(time.UnixMilli(t)),
					"count":     b.count, "errors": b.errors, "avgDurationMs": avg,
				})
			}
			writeJSON(w, 200, map[string]any{"hours": hours, "items": items})
			return nil
		}))

	rt.add(http.MethodGet, "/api/monitoring/breakdowns",
		a.requirePermission("monitoring:view", func(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
			hours := parseHours(r.URL.Query().Get("hours"))
			since := time.Now().Add(-time.Duration(hours) * time.Hour)
			ctx := r.Context()
			a.flushRequestLogs(ctx)
			allLogs, err := listTyped[RequestLogDoc](ctx, a.Store, "requestLogs")
			if err != nil {
				return err
			}
			var logs []RequestLogDoc
			for _, log := range allLogs {
				if createdAt, err := time.Parse(time.RFC3339Nano, log.CreatedAt); err == nil && !createdAt.Before(since) {
					logs = append(logs, log)
				}
			}
			unknown := func(s *string) string {
				if s == nil {
					return "(알 수 없음)"
				}
				return *s
			}
			writeJSON(w, 200, map[string]any{
				"hours": hours, "total": len(logs),
				"byOs":           breakdown(logs, func(log RequestLogDoc) string { return unknown(log.ClientOS) }),
				"byAppVersion":   breakdown(logs, func(log RequestLogDoc) string { return unknown(log.ClientAppVersion) }),
				"byOsVersion":    breakdown(logs, func(log RequestLogDoc) string { return unknown(log.ClientOSVersion) }),
				"byTransferType": breakdown(logs, func(log RequestLogDoc) string { return log.TransferType }),
				"byEncryption": breakdown(logs, func(log RequestLogDoc) string {
					if log.Encrypted {
						return "encrypted"
					}
					return "plain"
				}),
				"byEncryptionVersion": breakdown(logs, func(log RequestLogDoc) string {
					if log.EncryptionVersion != "" {
						return log.EncryptionVersion
					}
					if log.Encrypted {
						return "v1"
					}
					return "none"
				}),
				"byStatusCode": breakdown(logs, func(log RequestLogDoc) string { return strconv.Itoa(log.StatusCode) }),
				"byProtocol":   breakdown(logs, func(log RequestLogDoc) string { return log.Protocol }),
				"byRoute":      breakdown(logs, func(log RequestLogDoc) string { return log.RouteSlug }),
				"byClient": breakdown(logs, func(log RequestLogDoc) string {
					if log.ClientAppID == nil {
						return "(익명)"
					}
					return *log.ClientAppID
				}),
				"byMethod": breakdown(logs, func(log RequestLogDoc) string { return log.Method }),
			})
			return nil
		}))
}

func parseHours(raw string) int {
	hours, err := strconv.Atoi(raw)
	if err != nil || hours == 0 {
		// Node판: Number(query.hours ?? 24) || 24 후 1..720으로 제한합니다.
		if parsed, parseErr := strconv.ParseFloat(raw, 64); parseErr == nil && parsed != 0 {
			hours = int(parsed)
		} else {
			hours = 24
		}
	}
	if hours < 1 {
		hours = 1
	}
	if hours > 24*30 {
		hours = 24 * 30
	}
	return hours
}

var _ = json.RawMessage{}
