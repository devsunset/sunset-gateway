package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"strings"
	"testing"
	"time"
)

func TestWeightedLBHealthCacheSSE(t *testing.T) {
	env := setupEnv(t)
	env.createRoute(t, "lb", map[string]any{
		"authRequired": false,
		"upstreams": []any{
			map[string]any{"url": env.upstream.URL, "weight": 3, "enabled": true},
			map[string]any{"url": env.upstream2.URL, "weight": 1, "enabled": true},
		},
	})
	before1, before2 := env.hits1.Load(), env.hits2.Load()
	for i := 0; i < 8; i++ {
		if resp := env.request("GET", "/gw/lb/echo", nil, nil); resp.status != 200 {
			t.Fatalf("lb %d: %d %s", i, resp.status, resp.body)
		}
	}
	if env.hits1.Load()-before1 != 6 || env.hits2.Load()-before2 != 2 {
		t.Fatalf("weighted distribution: %d/%d", env.hits1.Load()-before1, env.hits2.Load()-before2)
	}

	// 죽은 업스트림은 헬스체크 후 분산에서 제외됩니다.
	deadListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadURL := "http://" + deadListener.Addr().String()
	deadListener.Close()
	route := env.createRoute(t, "lb-health", map[string]any{
		"authRequired": false,
		"upstreams": []any{
			map[string]any{"url": deadURL, "weight": 1, "enabled": true},
			map[string]any{"url": env.upstream2.URL, "weight": 1, "enabled": true},
		},
	})
	check := env.request("POST", "/api/routes/"+route["id"].(string)+"/health-check",
		nil, env.adminHeaders())
	if check.json["ok"] != true || len(check.json["upstreams"].([]any)) != 2 {
		t.Fatalf("health check: %s", check.body)
	}
	upstreams := check.json["upstreams"].([]any)
	if upstreams[0].(map[string]any)["ok"] != false ||
		upstreams[1].(map[string]any)["ok"] != true {
		t.Fatalf("health results: %s", check.body)
	}
	before2 = env.hits2.Load()
	for i := 0; i < 3; i++ {
		if resp := env.request("GET", "/gw/lb-health/echo", nil, nil); resp.status != 200 {
			t.Fatalf("lb-health %d: %d", i, resp.status)
		}
	}
	if env.hits2.Load()-before2 != 3 {
		t.Fatalf("down upstream must be excluded: hits2 delta %d", env.hits2.Load()-before2)
	}

	env.createRoute(t, "cached", map[string]any{"authRequired": false, "cacheTtlSeconds": 60})
	first := env.request("GET", "/gw/cached/count", nil, nil)
	if first.headers.Get("X-Sunset-Cache") != "miss" {
		t.Fatalf("cache miss expected: %v", first.headers)
	}
	second := env.request("GET", "/gw/cached/count", nil, nil)
	if second.headers.Get("X-Sunset-Cache") != "hit" ||
		second.json["count"] != first.json["count"] {
		t.Fatalf("cache hit expected: %v %s", second.headers, second.body)
	}
	other := env.request("GET", "/gw/cached/count?x=1", nil, nil)
	if other.headers.Get("X-Sunset-Cache") != "miss" {
		t.Fatalf("cache miss for other query: %v", other.headers)
	}

	env.createRoute(t, "sse", map[string]any{"authRequired": false, "timeoutMs": 100})
	sse := env.request("GET", "/gw/sse/sse", nil, map[string]string{"Accept": "text/event-stream"})
	if sse.status != 200 || !strings.Contains(string(sse.body), "data: first") ||
		!strings.Contains(string(sse.body), "data: second") {
		t.Fatalf("sse: %d %s", sse.status, sse.body)
	}
}

func TestWebSocketTunnel(t *testing.T) {
	env := setupEnv(t)
	env.createRoute(t, "ws-echo", map[string]any{"upstreamUrl": env.wsUpstream.URL})
	address := strings.TrimPrefix(env.server.URL, "http://")
	conn, err := net.DialTimeout("tcp", address, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	key := base64.StdEncoding.EncodeToString(make([]byte, 16))
	_, err = fmt.Fprintf(conn,
		"GET /gw/ws-echo/echo HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
			"Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nx-api-key: %s\r\n\r\n",
		address, key, demoAPIKey)
	if err != nil {
		t.Fatal(err)
	}
	buffer := make([]byte, 4096)
	received := []byte{}
	sentFrame := false
	for {
		n, err := conn.Read(buffer)
		if n > 0 {
			received = append(received, buffer[:n]...)
		}
		if !sentFrame && strings.Contains(string(received), "101") {
			sentFrame = true
			payload := []byte("hello")
			mask := []byte{1, 2, 3, 4}
			masked := make([]byte, len(payload))
			for i := range payload {
				masked[i] = payload[i] ^ mask[i%4]
			}
			frame := append([]byte{0x81, 0x80 | byte(len(payload))}, mask...)
			frame = append(frame, masked...)
			if _, err := conn.Write(frame); err != nil {
				t.Fatal(err)
			}
		}
		if strings.Contains(string(received), "hello") {
			break
		}
		if err != nil {
			t.Fatalf("websocket read: %v received=%q", err, received)
		}
	}
	if !strings.Contains(string(received), "101") {
		t.Fatalf("101 expected: %q", received)
	}
}

func TestRetryTimeoutCircuit(t *testing.T) {
	env := setupEnv(t)
	env.createRoute(t, "flaky", map[string]any{
		"authRequired": false, "retryCount": 2, "timeoutMs": 5000, "rateLimitPerMinute": 100,
	})
	retried := env.request("GET", "/gw/flaky/flaky", nil, nil)
	if retried.status != 200 || env.flakyHits.Load() < 2 {
		t.Fatalf("retry: %d hits=%d", retried.status, env.flakyHits.Load())
	}
	env.createRoute(t, "slow", map[string]any{
		"authRequired": false, "retryCount": 0, "timeoutMs": 100, "rateLimitPerMinute": 100,
	})
	timedOut := env.request("GET", "/gw/slow/slow", nil, nil)
	if timedOut.status != 504 || errorCode(timedOut) != "UPSTREAM_TIMEOUT" {
		t.Fatalf("timeout: %d %s", timedOut.status, timedOut.body)
	}

	env.request("PUT", "/api/settings", map[string]any{"values": map[string]any{
		"gateway.circuitBreakerThreshold": 2, "gateway.circuitBreakerResetMs": 60000,
	}}, env.adminHeaders())
	env.createRoute(t, "broken", map[string]any{
		"authRequired": false, "retryCount": 0, "timeoutMs": 5000, "rateLimitPerMinute": 100,
	})
	first := env.request("GET", "/gw/broken/fail", nil, nil)
	second := env.request("GET", "/gw/broken/fail", nil, nil)
	third := env.request("GET", "/gw/broken/fail", nil, nil)
	env.request("PUT", "/api/settings", map[string]any{"values": map[string]any{
		"gateway.circuitBreakerThreshold": 5, "gateway.circuitBreakerResetMs": 30000,
	}}, env.adminHeaders())
	if first.status != 500 || second.status != 500 {
		t.Fatalf("circuit failures: %d %d", first.status, second.status)
	}
	if third.status != 503 || errorCode(third) != "CIRCUIT_OPEN" ||
		third.headers.Get("Retry-After") == "" {
		t.Fatalf("circuit open: %d %s", third.status, third.body)
	}
}

func TestRBACSettingsAI(t *testing.T) {
	env := setupEnv(t)
	created := env.request("POST", "/api/users", map[string]any{
		"username": "viewer1", "displayName": "조회자",
		"password": "viewer-password", "roles": []string{"VIEWER"},
	}, env.adminHeaders())
	if created.status != 201 {
		t.Fatalf("create viewer: %d %s", created.status, created.body)
	}
	viewerLogin := env.request("POST", "/api/auth/login", map[string]string{
		"username": "viewer1", "password": "viewer-password",
	}, nil)
	viewerToken := viewerLogin.json["token"].(string)
	viewerHeaders := map[string]string{"Authorization": "Bearer " + viewerToken}
	env.request("POST", "/api/auth/change-password", map[string]string{
		"currentPassword": "viewer-password", "newPassword": "viewer-changed",
	}, viewerHeaders)
	viewerLogin = env.request("POST", "/api/auth/login", map[string]string{
		"username": "viewer1", "password": "viewer-changed",
	}, nil)
	viewerHeaders = map[string]string{"Authorization": "Bearer " + viewerLogin.json["token"].(string)}

	view := env.request("GET", "/api/routes", nil, viewerHeaders)
	if view.status != 200 {
		t.Fatalf("viewer view: %d", view.status)
	}
	manage := env.request("POST", "/api/routes", map[string]any{
		"slug": "nope", "name": "금지", "upstreamUrl": env.upstream.URL,
	}, viewerHeaders)
	if manage.status != 403 || errorCode(manage) != "FORBIDDEN" {
		t.Fatalf("viewer manage: %d %s", manage.status, manage.body)
	}
	noAuth := env.request("GET", "/api/routes", nil, nil)
	if noAuth.status != 401 {
		t.Fatalf("no auth: %d", noAuth.status)
	}

	settings := env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"session.ttlMinutes": 45},
	}, env.adminHeaders())
	if settings.json["values"].(map[string]any)["session.ttlMinutes"].(float64) != 45 {
		t.Fatalf("settings: %s", settings.body)
	}
	session := env.request("POST", "/gw/_session", nil, env.demoHeaders())
	expiresAt, _ := time.Parse(time.RFC3339Nano, session.json["expiresAt"].(string))
	if time.Until(expiresAt) < 44*time.Minute {
		t.Fatalf("session ttl effect: %v", expiresAt)
	}
	unknownSetting := env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"unknown.key": 1},
	}, env.adminHeaders())
	if unknownSetting.status != 400 {
		t.Fatalf("unknown setting: %d", unknownSetting.status)
	}

	aiStatus := env.request("GET", "/api/ai/status", nil, env.adminHeaders())
	if aiStatus.json["externalAi"] != false || aiStatus.json["ruleBased"] != true {
		t.Fatalf("ai status: %s", aiStatus.body)
	}
	analyzed := env.request("POST", "/api/ai/analyze", nil, env.adminHeaders())
	if analyzed.status != 200 {
		t.Fatalf("ai analyze: %d %s", analyzed.status, analyzed.body)
	}
	suggestions := env.request("GET", "/api/ai/suggestions?status=pending&pageSize=100",
		nil, env.adminHeaders())
	for _, item := range suggestions.json["items"].([]any) {
		suggestion := item.(map[string]any)
		if suggestion["type"] == "unused-route" {
			approved := env.request("POST",
				"/api/ai/suggestions/"+suggestion["id"].(string)+"/approve", nil, env.adminHeaders())
			if approved.json["suggestion"].(map[string]any)["status"] != "approved" {
				t.Fatalf("approve: %s", approved.body)
			}
			break
		}
	}
}

func TestClientKeysAndRotation(t *testing.T) {
	env := setupEnv(t)
	client := env.request("POST", "/api/clients", map[string]any{
		"name": "신규 앱", "appId": "new-app", "allowedRouteSlugs": []string{"echo"},
	}, env.adminHeaders())
	if client.status != 201 {
		t.Fatalf("create client: %d %s", client.status, client.body)
	}
	clientID := client.json["id"].(string)
	issued := env.request("POST", "/api/clients/"+clientID+"/api-keys", nil, env.adminHeaders())
	if issued.status != 201 || !strings.HasPrefix(issued.json["apiKey"].(string), "sg_") {
		t.Fatalf("issue api key: %d %s", issued.status, issued.body)
	}
	apiKey := issued.json["apiKey"].(string)
	used := env.request("GET", "/gw/echo/echo", nil, map[string]string{"X-Api-Key": apiKey})
	if used.status != 200 {
		t.Fatalf("use api key: %d", used.status)
	}
	enc := env.request("POST", "/api/clients/"+clientID+"/encryption-key", nil, env.adminHeaders())
	if enc.json["hasEncryptionKey"] != true {
		t.Fatalf("encryption key: %s", enc.body)
	}
	keyBytes, _ := base64.StdEncoding.DecodeString(enc.json["encryptionKey"].(string))
	if len(keyBytes) != 32 {
		t.Fatalf("encryption key length: %d", len(keyBytes))
	}
	revoked := env.request("DELETE",
		"/api/clients/"+clientID+"/api-keys/"+issued.json["key"].(map[string]any)["id"].(string),
		nil, env.adminHeaders())
	if revoked.status != 200 {
		t.Fatalf("revoke: %d", revoked.status)
	}
	afterRevoke := env.request("GET", "/gw/echo/echo", nil, map[string]string{"X-Api-Key": apiKey})
	if afterRevoke.status != 401 {
		t.Fatalf("after revoke: %d", afterRevoke.status)
	}
	permissions := env.request("GET", "/api/permissions", nil, env.adminHeaders())
	if permissions.json["total"].(float64) != 16 {
		t.Fatalf("permissions total: %s", permissions.body)
	}

	// 키 교체 후 옛 키 거부
	rotateClient := env.request("POST", "/api/clients", map[string]any{
		"name": "회전 앱", "appId": "rotate-app", "allowedRouteSlugs": []string{"mode-optional"},
	}, env.adminHeaders())
	rotateID := rotateClient.json["id"].(string)
	rotateAPIKey := env.request("POST", "/api/clients/"+rotateID+"/api-keys",
		nil, env.adminHeaders()).json["apiKey"].(string)
	key1Resp := env.request("POST", "/api/clients/"+rotateID+"/encryption-key", nil, env.adminHeaders())
	key1, _ := base64.StdEncoding.DecodeString(key1Resp.json["encryptionKey"].(string))
	if key1Resp.json["encryptionKeyVersion"].(float64) != 1 {
		t.Fatalf("key version 1: %s", key1Resp.body)
	}
	sendWith := func(key []byte) testResponse {
		frame, err := encryptV2Frame([]byte(`{"n":1}`), key, v2Aad("mode-optional", "rotate-app"))
		if err != nil {
			t.Fatal(err)
		}
		return env.rawRequest("POST", "/gw/mode-optional/echo", frame, map[string]string{
			"X-Api-Key": rotateAPIKey, "Content-Type": v2ContentType, "X-Sunset-Encrypted": "v2",
		})
	}
	if resp := sendWith(key1); resp.status != 200 {
		t.Fatalf("send key1: %d %s", resp.status, resp.body)
	}
	if resp := sendWith(key1); resp.status != 200 {
		t.Fatalf("send key1 again: %d", resp.status)
	}
	if env.app.KeyCache.Hits == 0 {
		t.Fatal("key cache hits expected")
	}
	key2Resp := env.request("POST", "/api/clients/"+rotateID+"/encryption-key", nil, env.adminHeaders())
	key2, _ := base64.StdEncoding.DecodeString(key2Resp.json["encryptionKey"].(string))
	if key2Resp.json["encryptionKeyVersion"].(float64) != 2 ||
		key2Resp.json["encryptionKeyFingerprint"] == key1Resp.json["encryptionKeyFingerprint"] {
		t.Fatalf("key rotation: %s", key2Resp.body)
	}
	oldKeyResp := sendWith(key1)
	if oldKeyResp.status != 400 || errorCode(oldKeyResp) != "DECRYPTION_FAILED" {
		t.Fatalf("old key rejected: %d %s", oldKeyResp.status, oldKeyResp.body)
	}
	if resp := sendWith(key2); resp.status != 200 {
		t.Fatalf("send key2: %d", resp.status)
	}
}

func TestOperationsSecurity(t *testing.T) {
	env := setupEnv(t)
	metrics := env.request("GET", "/metrics", nil, nil)
	if metrics.status != 200 ||
		!strings.Contains(string(metrics.body), "sunset_gateway_requests_total") ||
		!strings.Contains(string(metrics.body), "sunset_gateway_dependency_fallback") ||
		!strings.Contains(string(metrics.body), "sunset_gateway_cache_requests_total") ||
		!strings.Contains(string(metrics.body), "sunset_gateway_log_dropped_total") ||
		!strings.Contains(string(metrics.body), `sunset_gateway_encryption_requests_total{version="v2"}`) ||
		!strings.Contains(string(metrics.body), "sunset_gateway_log_queue_depth") {
		t.Fatalf("metrics: %s", metrics.body)
	}
	auditLogs := env.request("GET", "/api/audit-logs?pageSize=5", nil, env.adminHeaders())
	if auditLogs.json["total"].(float64) == 0 {
		t.Fatalf("audit logs: %s", auditLogs.body)
	}

	allowed := env.request("GET", "/health", nil, map[string]string{"Origin": "https://console.example"})
	if allowed.headers.Get("Access-Control-Allow-Origin") != "https://console.example" {
		t.Fatalf("cors allowed: %v", allowed.headers)
	}
	denied := env.request("GET", "/health", nil, map[string]string{"Origin": "https://evil.example"})
	if denied.headers.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("cors denied: %v", denied.headers)
	}

	for _, headers := range []map[string]any{
		{"authorization": "Bearer x"}, {"host": "evil"}, {"x-api-key": "k"},
	} {
		slug := "bad-" + strings.ReplaceAll(fmt.Sprint(headers), " ", "-")
		slug = strings.ToLower(slug)
		// slug 규칙에 맞게 단순화합니다.
		for key := range headers {
			slug = "bad-" + key
		}
		resp := env.request("POST", "/api/routes", map[string]any{
			"slug": slug, "name": "금지", "upstreamUrl": env.upstream.URL, "headers": headers,
		}, env.adminHeaders())
		if resp.status != 400 || errorCode(resp) != "HEADER_FORBIDDEN" {
			t.Fatalf("forbidden header %v: %d %s", headers, resp.status, resp.body)
		}
	}
	env.createRoute(t, "custom-header", map[string]any{
		"authRequired": false, "headers": map[string]any{"x-custom": "sunset"},
	})
	proxied := env.request("GET", "/gw/custom-header/echo", nil, nil)
	if proxied.json["customHeader"] != "sunset" {
		t.Fatalf("custom header: %s", proxied.body)
	}

	for i := 0; i < 5; i++ {
		resp := env.request("POST", "/api/auth/login", map[string]string{
			"username": "lockprobe", "password": "wrong-password",
		}, nil)
		if resp.status != 401 {
			t.Fatalf("login fail %d: %d", i, resp.status)
		}
	}
	locked := env.request("POST", "/api/auth/login", map[string]string{
		"username": "lockprobe", "password": "wrong-password",
	}, nil)
	if locked.status != 429 || errorCode(locked) != "LOGIN_LOCKED" ||
		locked.headers.Get("Retry-After") == "" {
		t.Fatalf("login locked: %d %s", locked.status, locked.body)
	}

	me := env.request("GET", "/api/auth/me", nil, env.adminHeaders())
	adminID := me.json["user"].(map[string]any)["id"].(string)
	wrongAudCfg := env.app.Config
	wrongAudCfg.JWTAudience = "other-app"
	wrongAudToken, err := signToken(wrongAudCfg, &UserDoc{ID: adminID})
	if err != nil {
		t.Fatal(err)
	}
	rejected := env.request("GET", "/api/auth/me", nil,
		map[string]string{"Authorization": "Bearer " + wrongAudToken})
	if rejected.status != 401 {
		t.Fatalf("wrong aud: %d", rejected.status)
	}
	expiredCfg := env.app.Config
	expiredCfg.JWTExpiresIn = "-1s"
	expiredToken, err := signToken(expiredCfg, &UserDoc{ID: adminID})
	if err != nil {
		t.Fatal(err)
	}
	expired := env.request("GET", "/api/auth/me", nil,
		map[string]string{"Authorization": "Bearer " + expiredToken})
	if expired.status != 401 {
		t.Fatalf("expired token: %d", expired.status)
	}
}

func TestExportImportAuditTrace(t *testing.T) {
	env := setupEnv(t)
	csv := env.request("GET", "/api/logs/export?format=csv", nil, env.adminHeaders())
	if csv.status != 200 || !strings.Contains(csv.headers.Get("Content-Type"), "text/csv") ||
		!strings.Contains(strings.Split(string(csv.body), "\n")[0], "encryptionVersion") {
		t.Fatalf("csv export: %d %s", csv.status, csv.body)
	}
	jsonExport := env.request("GET", "/api/logs/export?format=json&routeSlug=mode-optional",
		nil, env.adminHeaders())
	if jsonExport.json["total"].(float64) == 0 {
		t.Fatalf("json export: %s", jsonExport.body)
	}
	badFormat := env.request("GET", "/api/logs/export?format=xml", nil, env.adminHeaders())
	if badFormat.status != 400 {
		t.Fatalf("bad format: %d", badFormat.status)
	}

	exported := env.request("GET", "/api/admin/export", nil, env.adminHeaders())
	if exported.status != 200 {
		t.Fatalf("admin export: %d", exported.status)
	}
	exportedText := string(exported.body)
	if strings.Contains(exportedText, "encryptionKeyEncrypted") ||
		strings.Contains(exportedText, "passwordHash") ||
		strings.Contains(exportedText, `"hash"`) {
		t.Fatalf("export must not contain secrets: %s", exportedText)
	}
	payload := exported.json
	routes := payload["routes"].([]any)
	for _, item := range routes {
		route := item.(map[string]any)
		if route["slug"] == "mode-off" {
			route["name"] = "가져온 이름"
		}
	}
	clients := payload["clients"].([]any)
	payload["clients"] = append(clients, map[string]any{
		"name": "가져온 앱", "appId": "imported-app", "description": "",
		"enabled": true, "allowedRouteSlugs": []string{"mode-off"}, "rateLimitPerMinute": 100,
	})
	imported := env.request("POST", "/api/admin/import", payload, env.adminHeaders())
	if imported.status != 200 || imported.json["counts"].(map[string]any)["routes"].(float64) == 0 {
		t.Fatalf("admin import: %d %s", imported.status, imported.body)
	}
	renamed := env.request("GET", "/api/routes?q=mode-off", nil, env.adminHeaders())
	if renamed.json["items"].([]any)[0].(map[string]any)["name"] != "가져온 이름" {
		t.Fatalf("imported route name: %s", renamed.body)
	}
	importedClients := env.request("GET", "/api/clients?q=imported-app", nil, env.adminHeaders())
	importedClient := importedClients.json["items"].([]any)[0].(map[string]any)
	if len(importedClient["apiKeys"].([]any)) != 0 || importedClient["hasEncryptionKey"] != false {
		t.Fatalf("imported client keys: %s", importedClients.body)
	}

	auditLogs := env.request("GET", "/api/audit-logs?pageSize=100", nil, env.adminHeaders())
	items := auditLogs.json["items"].([]any)
	if len(items) <= 2 {
		t.Fatalf("audit items: %d", len(items))
	}
	hashes := map[string]bool{}
	for _, item := range items {
		entry := item.(map[string]any)
		if entry["hash"] == "" || entry["prevHash"] == "" {
			t.Fatalf("audit hash chain fields: %v", entry)
		}
		hashes[entry["hash"].(string)] = true
	}
	linked := 0
	hasImport := false
	for _, item := range items {
		entry := item.(map[string]any)
		if entry["prevHash"] == "GENESIS" || hashes[entry["prevHash"].(string)] {
			linked++
		}
		if entry["action"] == "admin.import" {
			hasImport = true
		}
	}
	if linked != len(items) || !hasImport {
		t.Fatalf("audit chain linked=%d/%d import=%v", linked, len(items), hasImport)
	}

	traceID := strings.Repeat("a", 32)
	resp := env.request("GET", "/gw/mode-optional/echo", nil, map[string]string{
		"X-Api-Key":   demoAPIKey,
		"Traceparent": "00-" + traceID + "-" + strings.Repeat("b", 16) + "-01",
	})
	if resp.status != 200 || !strings.Contains(resp.headers.Get("Traceparent"), traceID) {
		t.Fatalf("traceparent response: %v", resp.headers)
	}
	if !strings.Contains(env.lastTrace.Load().(string), traceID) ||
		strings.Contains(env.lastTrace.Load().(string), strings.Repeat("b", 16)) {
		t.Fatalf("traceparent upstream: %s", env.lastTrace.Load())
	}
	if err := env.app.Tracer.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	spans := env.otlpPayloads.join()
	if !strings.Contains(spans, traceID) || !strings.Contains(spans, "resourceSpans") {
		t.Fatalf("otlp spans: %s", spans)
	}
}

func TestSyncPrivateUpstreamBodyLimit(t *testing.T) {
	env := setupEnv(t)
	kv := NewMemoryKv()
	metrics := NewMetrics()
	circuits := newCircuitStore()
	circuits.circuits["slug|http://up"] = &CircuitState{
		Failures: 3, OpenUntil: time.Now().Add(10 * time.Second).UnixMilli(),
	}
	syncState := NewSharedStateSync(kv, metrics, circuits, true)
	syncState.MarkCircuitDirty("slug|http://up")
	metrics.Inc("cache_requests", map[string]string{"result": "hit"}, 4)
	if err := syncState.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	circuitRaw, ok, _ := kv.Get(context.Background(), "circuit:slug|http://up")
	if !ok || !strings.Contains(circuitRaw, `"failures":3`) {
		t.Fatalf("circuit shared: %s", circuitRaw)
	}
	metricRaw, _, _ := kv.Get(context.Background(), "metrics:cache_requests|result=hit")
	if metricRaw != "4" {
		t.Fatalf("metric shared: %s", metricRaw)
	}
	circuits2 := newCircuitStore()
	sync2 := NewSharedStateSync(kv, NewMetrics(), circuits2, true)
	sync2.PullCircuit(context.Background(), "slug|http://up")
	pulled, ok := circuits2.get("slug|http://up")
	if !ok || pulled.OpenUntil <= time.Now().UnixMilli() {
		t.Fatalf("pulled circuit: %+v", pulled)
	}

	env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"gateway.allowPrivateUpstream": false},
	}, env.adminHeaders())
	blocked := env.request("POST", "/api/routes", map[string]any{
		"slug": "private-blocked", "name": "사설", "upstreamUrl": env.upstream.URL,
	}, env.adminHeaders())
	env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"gateway.allowPrivateUpstream": true},
	}, env.adminHeaders())
	if blocked.status != 400 || errorCode(blocked) != "UPSTREAM_INVALID" {
		t.Fatalf("private upstream blocked: %d %s", blocked.status, blocked.body)
	}

	// 작은 bodyLimit 앱: 413과 CORS 기본값(반사 금지)
	cfg := env.app.Config
	cfg.AdminPassword = ""
	cfg.SeedDemo = false
	cfg.CORSOrigins = nil
	cfg.OTLPEndpoint = ""
	cfg.BodyLimitBytes = 100
	smallApp, err := buildApp(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer smallApp.close(context.Background())
	now := nowIso()
	route := RouteDoc{
		ID: "route-1", Slug: "small", Name: "작은 제한", UpstreamURL: env.upstream.URL,
		Methods: []string{"POST"}, AuthRequired: false, EncryptionMode: strPtr("off"),
		RateLimitPerMinute: 10000, TimeoutMs: 5000, StripPrefix: true, Enabled: true,
		Tags: []string{}, Headers: map[string]string{}, HealthPath: "/health",
		LastHealthStatus: "unknown", CreatedAt: now, UpdatedAt: now,
	}
	if err := putTyped(context.Background(), smallApp.Store, "routes", route.ID, route); err != nil {
		t.Fatal(err)
	}
	smallApp.Snapshot.Invalidate()
	smallEnv := &testEnv{app: smallApp, server: newTestServer(t, smallApp)}
	tooLarge := smallEnv.request("POST", "/gw/small/echo",
		map[string]any{"data": strings.Repeat("x", 200)}, nil)
	if tooLarge.status != 413 {
		t.Fatalf("body limit: %d %s", tooLarge.status, tooLarge.body)
	}
	cors := smallEnv.request("GET", "/health", nil, map[string]string{"Origin": "https://console.example"})
	if cors.headers.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("cors default must not reflect: %v", cors.headers)
	}
}

func TestLogQueueAndCryptoUnits(t *testing.T) {
	store := NewMemoryStore()
	metrics := NewMetrics()
	queue := NewLogQueue(store, metrics)
	queue.maxQueue = 2
	queue.flushMs = time.Minute
	makeLog := func(id string) RequestLogDoc {
		return RequestLogDoc{
			ID: id, RequestID: id, CreatedAt: nowIso(), RouteSlug: "unit",
			Method: "GET", Path: "/gw/unit", StatusCode: 200, DurationMs: 1,
			TransferType: "general", Protocol: "http", IP: "127.0.0.1",
		}
	}
	queue.Enqueue(makeLog("a"))
	queue.Enqueue(makeLog("b"))
	queue.Enqueue(makeLog("c"))
	if queue.DroppedCount() != 1 {
		t.Fatalf("dropped: %d", queue.DroppedCount())
	}
	logs, _ := store.List(context.Background(), "requestLogs")
	if len(logs) != 0 {
		t.Fatalf("async queue must not write immediately: %d", len(logs))
	}
	if err := queue.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	logs, _ = store.List(context.Background(), "requestLogs")
	if len(logs) != 2 || metrics.CounterValue("log_dropped", nil) != 1 {
		t.Fatalf("flushed logs: %d", len(logs))
	}

	frame, err := encryptV2Frame([]byte("hello"), demoKeyBytes(), v2Aad("sample", "demo-web"))
	if err != nil {
		t.Fatal(err)
	}
	if len(frame) != 5+29 {
		t.Fatalf("v2 overhead must be 29 bytes: frame=%d", len(frame))
	}
	plaintext, err := decryptV2Frame(frame, demoKeyBytes(), v2Aad("sample", "demo-web"))
	if err != nil || string(plaintext) != "hello" {
		t.Fatalf("v2 roundtrip: %v %s", err, plaintext)
	}
	if _, err := decryptV2Frame(frame, demoKeyBytes(), v2Aad("other", "demo-web")); err == nil {
		t.Fatal("aad mismatch must fail")
	}
	encrypted, err := encryptAtRest(demoEncryptionKeyB64, "secret")
	if err != nil {
		t.Fatal(err)
	}
	decrypted, err := decryptAtRest(encrypted, "secret")
	if err != nil || decrypted != demoEncryptionKeyB64 {
		t.Fatalf("at-rest roundtrip: %v", err)
	}
	if len(keyFingerprint(demoKeyBytes())) != 16 {
		t.Fatal("fingerprint length")
	}
}
