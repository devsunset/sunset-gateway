package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type otlpCapture struct {
	mu       sync.Mutex
	payloads []string
}

func (c *otlpCapture) add(payload string) {
	c.mu.Lock()
	c.payloads = append(c.payloads, payload)
	c.mu.Unlock()
}

func (c *otlpCapture) join() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.payloads, "\n")
}

type testEnv struct {
	app          *App
	server       *httptest.Server
	upstream     *httptest.Server
	upstream2    *httptest.Server
	wsUpstream   *httptest.Server
	otlpPayloads *otlpCapture
	adminToken   string
	demoClientID string
	allowedSlugs map[string]bool
	hits1        *atomic.Int64
	hits2        *atomic.Int64
	countHits    *atomic.Int64
	flakyHits    *atomic.Int64
	lastTrace    *atomic.Value
	lastReqID    *atomic.Value
}

var (
	sharedEnv  *testEnv
	sharedOnce sync.Once
)

func makeUpstream(onHit func(), countHits, flakyHits *atomic.Int64, lastTrace, lastReqID *atomic.Value) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		onHit()
		lastTrace.Store(r.Header.Get("Traceparent"))
		lastReqID.Store(r.Header.Get("X-Request-Id"))
		body, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasPrefix(r.URL.Path, "/fail"):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"error":"boom"}`))
		case strings.HasPrefix(r.URL.Path, "/flaky"):
			if flakyHits.Add(1) == 1 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(503)
				_, _ = w.Write([]byte(`{"error":"try again"}`))
				return
			}
			writeEcho(w, r, body)
		case strings.HasPrefix(r.URL.Path, "/slow"):
			time.Sleep(600 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"slow":true}`))
		case strings.HasPrefix(r.URL.Path, "/download"):
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Disposition", `attachment; filename="hello.txt"`)
			_, _ = w.Write([]byte("download-body"))
		case strings.HasPrefix(r.URL.Path, "/big"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(fmt.Sprintf(`{"data":%q}`, strings.Repeat("x", 3000))))
		case strings.HasPrefix(r.URL.Path, "/count"):
			count := countHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(fmt.Sprintf(`{"count":%d}`, count)))
		case strings.HasPrefix(r.URL.Path, "/sse"):
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("data: first\n\n"))
			w.(http.Flusher).Flush()
			time.Sleep(350 * time.Millisecond)
			_, _ = w.Write([]byte("data: second\n\n"))
		default:
			writeEcho(w, r, body)
		}
	}))
}

func writeEcho(w http.ResponseWriter, r *http.Request, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	payload, _ := marshalNoEscape(map[string]any{
		"ok": true, "method": r.Method, "url": r.URL.RequestURI(),
		"body": string(body), "contentType": nilOrString(r.Header.Get("Content-Type")),
		"customHeader":    nilOrString(r.Header.Get("X-Custom")),
		"contentEncoding": nilOrString(r.Header.Get("Content-Encoding")),
		"traceparent":     nilOrString(r.Header.Get("Traceparent")),
	})
	_, _ = w.Write(payload)
}

func nilOrString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func setupEnv(t *testing.T) *testEnv {
	t.Helper()
	sharedOnce.Do(func() {
		hits1, hits2, countHits, flakyHits := &atomic.Int64{}, &atomic.Int64{}, &atomic.Int64{}, &atomic.Int64{}
		lastTrace, lastReqID := &atomic.Value{}, &atomic.Value{}
		lastTrace.Store("")
		lastReqID.Store("")
		upstream := makeUpstream(func() { hits1.Add(1) }, countHits, flakyHits, lastTrace, lastReqID)
		upstream2 := makeUpstream(func() { hits2.Add(1) }, countHits, flakyHits, lastTrace, lastReqID)
		wsUpstream := httptest.NewServer(http.HandlerFunc(wsEchoHandler))
		otlpPayloads := &otlpCapture{}
		otlpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			otlpPayloads.add(string(body))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		}))

		cfg := Config{
			Port: 8280, Host: "127.0.0.1",
			JWTSecret: "test-secret", JWTExpiresIn: "8h",
			JWTIssuer: "sunset-gateway", JWTAudience: "sunset-gateway-console",
			AdminUsername: "admin", AdminPassword: "initial-password",
			SeedDemo: true, SampleServiceURL: upstream.URL,
			LogLevel: "silent", CORSOrigins: []string{"https://console.example"},
			BodyLimitBytes: 10 * 1024 * 1024, OTLPEndpoint: otlpServer.URL,
		}
		app, err := buildApp(context.Background(), cfg)
		if err != nil {
			panic(err)
		}
		env := &testEnv{
			app: app, server: httptest.NewServer(app.handler()),
			upstream: upstream, upstream2: upstream2, wsUpstream: wsUpstream,
			otlpPayloads: otlpPayloads, allowedSlugs: map[string]bool{"sample": true},
			hits1: hits1, hits2: hits2, countHits: countHits, flakyHits: flakyHits,
			lastTrace: lastTrace, lastReqID: lastReqID,
		}
		// 시드 관리자 로그인 → 비밀번호 변경 → 재로그인
		login := env.request("POST", "/api/auth/login", map[string]string{
			"username": "admin", "password": "initial-password",
		}, nil)
		if login.status != 200 {
			panic("admin login failed: " + string(login.body))
		}
		if login.json["mustChangePassword"] != true {
			panic("mustChangePassword expected")
		}
		env.adminToken = login.json["token"].(string)
		blocked := env.request("GET", "/api/routes", nil, env.adminHeaders())
		if blocked.status != 403 || errorCode(blocked) != "PASSWORD_CHANGE_REQUIRED" {
			panic("password change gate failed: " + string(blocked.body))
		}
		changed := env.request("POST", "/api/auth/change-password", map[string]string{
			"currentPassword": "initial-password", "newPassword": "changed-password",
		}, env.adminHeaders())
		if changed.status != 200 {
			panic("change password failed: " + string(changed.body))
		}
		relogin := env.request("POST", "/api/auth/login", map[string]string{
			"username": "admin", "password": "changed-password",
		}, nil)
		env.adminToken = relogin.json["token"].(string)

		clients := env.request("GET", "/api/clients", nil, env.adminHeaders())
		for _, item := range clients.json["items"].([]any) {
			client := item.(map[string]any)
			if client["appId"] == "demo-web" {
				env.demoClientID = client["id"].(string)
				if client["hasEncryptionKey"] != true {
					panic("demo client encryption key expected")
				}
				if client["encryptionKeyVersion"].(float64) != 1 {
					panic("demo key version 1 expected")
				}
				if len(client["encryptionKeyFingerprint"].(string)) != 16 {
					panic("fingerprint length 16 expected")
				}
			}
		}
		sharedEnv = env
	})
	return sharedEnv
}

func wsEchoHandler(w http.ResponseWriter, r *http.Request) {
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		w.WriteHeader(500)
		return
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	key := r.Header.Get("Sec-WebSocket-Key")
	hash := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	accept := base64.StdEncoding.EncodeToString(hash[:])
	_, _ = fmt.Fprintf(conn,
		"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		accept)
	frame := make([]byte, 64)
	n, err := buffered.Read(frame)
	if err != nil || n < 2 {
		return
	}
	masked := frame[1]&0x80 != 0
	length := int(frame[1] & 0x7f)
	payloadOffset := 2
	if masked {
		payloadOffset += 4
	}
	payload := append([]byte{}, frame[payloadOffset:payloadOffset+length]...)
	if masked {
		for i := range payload {
			payload[i] ^= frame[2+i%4]
		}
	}
	_, _ = conn.Write(append([]byte{0x81, byte(len(payload))}, payload...))
	time.Sleep(100 * time.Millisecond)
}

type testResponse struct {
	status  int
	headers http.Header
	body    []byte
	json    map[string]any
}

func (e *testEnv) request(method, path string, payload any, headers map[string]string) testResponse {
	return e.rawRequest(method, path, payload, headers)
}

func (e *testEnv) rawRequest(method, path string, payload any, headers map[string]string) testResponse {
	var bodyReader io.Reader
	switch value := payload.(type) {
	case nil:
	case []byte:
		bodyReader = bytes.NewReader(value)
	case string:
		bodyReader = strings.NewReader(value)
	default:
		raw, _ := marshalNoEscape(value)
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.server.URL+path, bodyReader)
	if err != nil {
		panic(err)
	}
	if payload != nil {
		if _, isBytes := payload.([]byte); !isBytes {
			if _, isString := payload.(string); !isString {
				req.Header.Set("Content-Type", "application/json")
			}
		}
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	resp, err := client.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	result := testResponse{status: resp.StatusCode, headers: resp.Header, body: body}
	_ = json.Unmarshal(body, &result.json)
	return result
}

func (e *testEnv) adminHeaders() map[string]string {
	return map[string]string{"Authorization": "Bearer " + e.adminToken}
}

func (e *testEnv) demoHeaders() map[string]string {
	return map[string]string{"X-Api-Key": demoAPIKey}
}

func errorCode(resp testResponse) string {
	if resp.json == nil {
		return ""
	}
	if errObj, ok := resp.json["error"].(map[string]any); ok {
		code, _ := errObj["code"].(string)
		return code
	}
	return ""
}

func (e *testEnv) createRoute(t *testing.T, slug string, extra map[string]any) map[string]any {
	t.Helper()
	payload := map[string]any{
		"slug": slug, "name": slug, "upstreamUrl": e.upstream.URL,
		"authRequired": true, "rateLimitPerMinute": 10000, "timeoutMs": 5000,
	}
	for key, value := range extra {
		payload[key] = value
	}
	resp := e.request("POST", "/api/routes", payload, e.adminHeaders())
	if resp.status != 201 {
		t.Fatalf("route %s create: %d %s", slug, resp.status, resp.body)
	}
	e.allowedSlugs[slug] = true
	slugs := make([]string, 0, len(e.allowedSlugs))
	for allowed := range e.allowedSlugs {
		slugs = append(slugs, allowed)
	}
	e.request("PUT", "/api/clients/"+e.demoClientID,
		map[string]any{"allowedRouteSlugs": slugs}, e.adminHeaders())
	return resp.json
}

func demoKeyBytes() []byte {
	key, _ := base64.StdEncoding.DecodeString(demoEncryptionKeyB64)
	return key
}

func (e *testEnv) v2Request(slug, plaintext string, key []byte, appID string, extraHeaders map[string]string) testResponse {
	frame, err := encryptV2Frame([]byte(plaintext), key, v2Aad(slug, appID))
	if err != nil {
		panic(err)
	}
	headers := map[string]string{
		"X-Api-Key": demoAPIKey, "Content-Type": v2ContentType, "X-Sunset-Encrypted": "v2",
	}
	for name, value := range extraHeaders {
		headers[name] = value
	}
	return e.rawRequest("POST", "/gw/"+slug+"/echo", frame, headers)
}

func TestHealthReadyAndProxyBasics(t *testing.T) {
	env := setupEnv(t)
	health := env.request("GET", "/health", nil, nil)
	if health.status != 200 || health.json["status"] != "ok" {
		t.Fatalf("health: %d %s", health.status, health.body)
	}
	ready := env.request("GET", "/ready", nil, nil)
	if ready.json["status"] != "degraded" {
		t.Fatalf("ready degraded expected: %s", ready.body)
	}
	deps := ready.json["dependencies"].(map[string]any)
	if deps["database"].(map[string]any)["fallback"] != true ||
		deps["redis"].(map[string]any)["fallback"] != true {
		t.Fatalf("fallback flags: %s", ready.body)
	}
	if ready.headers.Get("X-Request-Id") == "" {
		t.Fatal("x-request-id header expected")
	}

	proxied := env.request("GET", "/gw/sample/echo?x=1", nil, map[string]string{
		"X-Api-Key": demoAPIKey, "X-Request-Id": "trace-test-1234",
		"X-Client-App": "demo-web", "X-Client-Os": "Android", "X-Client-App-Version": "1.2.3",
	})
	if proxied.status != 200 || proxied.json["url"] != "/echo?x=1" {
		t.Fatalf("proxy: %d %s", proxied.status, proxied.body)
	}
	if proxied.headers.Get("X-Sunset-Request-Id") != "trace-test-1234" ||
		proxied.headers.Get("X-Sunset-Route") != "sample" ||
		proxied.headers.Get("X-Sunset-Duration-Ms") == "" {
		t.Fatalf("gateway headers: %v", proxied.headers)
	}
	if env.lastReqID.Load() != "trace-test-1234" {
		t.Fatalf("upstream request id: %s", env.lastReqID.Load())
	}

	noKey := env.request("GET", "/gw/sample/echo", nil, nil)
	if noKey.status != 401 || errorCode(noKey) != "API_KEY_REQUIRED" {
		t.Fatalf("no key: %d %s", noKey.status, noKey.body)
	}
	badKey := env.request("GET", "/gw/sample/echo", nil, map[string]string{"X-Api-Key": "sg_wrong"})
	if badKey.status != 401 || errorCode(badKey) != "API_KEY_INVALID" {
		t.Fatalf("bad key: %d %s", badKey.status, badKey.body)
	}
	notFound := env.request("GET", "/gw/nope/echo", nil, env.demoHeaders())
	if notFound.status != 404 || errorCode(notFound) != "ROUTE_NOT_FOUND" {
		t.Fatalf("route not found: %d %s", notFound.status, notFound.body)
	}
	unknown := env.request("GET", "/nope", nil, nil)
	if unknown.status != 404 || errorCode(unknown) != "NOT_FOUND" {
		t.Fatalf("unknown path: %d %s", unknown.status, unknown.body)
	}
}

func TestRouteCRUDLogsMonitoring(t *testing.T) {
	env := setupEnv(t)
	env.createRoute(t, "echo", map[string]any{"encryptionMode": "optional"})
	proxied := env.request("POST", "/gw/echo/items", map[string]any{"name": "테스트"}, env.demoHeaders())
	if proxied.status != 200 {
		t.Fatalf("proxy post: %d %s", proxied.status, proxied.body)
	}
	var upstreamBody map[string]any
	if err := json.Unmarshal([]byte(proxied.json["body"].(string)), &upstreamBody); err != nil ||
		upstreamBody["name"] != "테스트" {
		t.Fatalf("upstream body: %s", proxied.body)
	}
	logs := env.request("GET", "/api/logs?routeSlug=echo", nil, env.adminHeaders())
	if logs.json["total"].(float64) < 1 {
		t.Fatalf("logs: %s", logs.body)
	}
	breakdowns := env.request("GET", "/api/monitoring/breakdowns?hours=24", nil, env.adminHeaders())
	if len(breakdowns.json["byRoute"].([]any)) == 0 || len(breakdowns.json["byOs"].([]any)) == 0 {
		t.Fatalf("breakdowns: %s", breakdowns.body)
	}
	timeseries := env.request("GET", "/api/monitoring/timeseries?hours=24", nil, env.adminHeaders())
	if len(timeseries.json["items"].([]any)) < 24 {
		t.Fatalf("timeseries: %s", timeseries.body)
	}
	dashboard := env.request("GET", "/api/dashboard/summary", nil, env.adminHeaders())
	if dashboard.json["routes"].(map[string]any)["total"].(float64) < 2 {
		t.Fatalf("dashboard: %s", dashboard.body)
	}
	if dashboard.json["system"].(map[string]any)["storeFallback"] != true {
		t.Fatalf("dashboard fallback: %s", dashboard.body)
	}
}

func TestEncryptionModesAndVersions(t *testing.T) {
	env := setupEnv(t)
	off := env.createRoute(t, "mode-off", nil)
	if off["encryptionMode"] != "off" || off["requireEncryption"] != false {
		t.Fatalf("off default: %v", off)
	}
	plain := env.request("POST", "/gw/mode-off/echo", map[string]any{"a": 1}, env.demoHeaders())
	if plain.status != 200 {
		t.Fatalf("plain to off: %d %s", plain.status, plain.body)
	}
	encryptedToOff := env.v2Request("mode-off", `{"a":1}`, demoKeyBytes(), "demo-web", nil)
	if encryptedToOff.status != 400 || errorCode(encryptedToOff) != "ENCRYPTION_NOT_ALLOWED" {
		t.Fatalf("encrypted to off: %d %s", encryptedToOff.status, encryptedToOff.body)
	}

	required := env.createRoute(t, "mode-required", map[string]any{"encryptionMode": "required"})
	if required["requireEncryption"] != true {
		t.Fatalf("required flag: %v", required)
	}
	plainToRequired := env.request("POST", "/gw/mode-required/echo",
		map[string]any{"a": 1}, env.demoHeaders())
	if plainToRequired.status != 400 || errorCode(plainToRequired) != "ENCRYPTION_REQUIRED" {
		t.Fatalf("plain to required: %d %s", plainToRequired.status, plainToRequired.body)
	}
	v2ToRequired := env.v2Request("mode-required", `{"a":2}`, demoKeyBytes(), "demo-web", nil)
	if v2ToRequired.status != 200 {
		t.Fatalf("v2 to required: %d %s", v2ToRequired.status, v2ToRequired.body)
	}

	env.createRoute(t, "mode-optional", map[string]any{"encryptionMode": "optional"})
	if resp := env.v2Request("mode-optional", `{"b":1}`, demoKeyBytes(), "demo-web", nil); resp.status != 200 {
		t.Fatalf("v2 optional: %d %s", resp.status, resp.body)
	}
	if resp := env.request("POST", "/gw/mode-optional/echo",
		map[string]any{"b": 2}, env.demoHeaders()); resp.status != 200 {
		t.Fatalf("plain optional: %d %s", resp.status, resp.body)
	}

	legacyRequired := env.createRoute(t, "legacy-required", map[string]any{"requireEncryption": true})
	if legacyRequired["encryptionMode"] != "required" {
		t.Fatalf("legacy required: %v", legacyRequired)
	}
	legacyOptional := env.createRoute(t, "legacy-optional", map[string]any{"requireEncryption": false})
	if legacyOptional["encryptionMode"] != "optional" || legacyOptional["requireEncryption"] != false {
		t.Fatalf("legacy optional: %v", legacyOptional)
	}

	// v1 봉투 호환
	envelope, err := encryptBody([]byte(`{"secret":"값"}`), demoKeyBytes())
	if err != nil {
		t.Fatal(err)
	}
	v1 := env.request("POST", "/gw/mode-optional/echo", envelope, map[string]string{
		"X-Api-Key": demoAPIKey, "X-Sunset-Encrypted": "aes-256-gcm",
	})
	if v1.status != 200 {
		t.Fatalf("v1: %d %s", v1.status, v1.body)
	}
	logs := env.request("GET", "/api/logs?routeSlug=mode-optional&pageSize=100", nil, env.adminHeaders())
	versions := map[string]bool{}
	for _, item := range logs.json["items"].([]any) {
		versions[item.(map[string]any)["encryptionVersion"].(string)] = true
	}
	if !versions["v1"] || !versions["v2"] || !versions["none"] {
		t.Fatalf("encryption versions in logs: %v", versions)
	}
}

func TestEncryptedResponseFieldAndGzip(t *testing.T) {
	env := setupEnv(t)
	resp := env.v2Request("mode-optional", `{"q":1}`, demoKeyBytes(), "demo-web",
		map[string]string{"X-Sunset-Encrypt-Response": "v2"})
	if resp.status != 200 || resp.headers.Get("X-Sunset-Encrypted") != "v2" ||
		!strings.Contains(resp.headers.Get("Content-Type"), v2ContentType) {
		t.Fatalf("encrypted response: %d %v", resp.status, resp.headers)
	}
	if len(resp.body) == 0 || resp.body[0] != 0x02 {
		t.Fatalf("v2 frame expected: %v", resp.body)
	}
	plaintext, err := decryptV2Frame(resp.body, demoKeyBytes(), v2ResponseAad("mode-optional", "demo-web"))
	if err != nil || !strings.Contains(string(plaintext), `"ok":true`) {
		t.Fatalf("decrypt response: %v %s", err, plaintext)
	}
	plain := env.request("POST", "/gw/mode-optional/echo", map[string]any{"q": 2}, map[string]string{
		"X-Api-Key": demoAPIKey, "X-Sunset-Encrypt-Response": "v2",
	})
	if plain.headers.Get("X-Sunset-Encrypted") != "" || plain.json["ok"] != true {
		t.Fatalf("plain response must not encrypt: %s", plain.body)
	}

	// 필드 암호화
	encField := func(value any) map[string]any {
		raw, _ := marshalNoEscape(value)
		frame, err := encryptV2Frame(raw, demoKeyBytes(), v2Aad("mode-optional", "demo-web"))
		if err != nil {
			t.Fatal(err)
		}
		return map[string]any{"$enc": base64.RawURLEncoding.EncodeToString(frame)}
	}
	fieldResp := env.request("POST", "/gw/mode-optional/echo", map[string]any{
		"name": "홍길동", "secret": encField("비밀값"),
		"nested": map[string]any{"token": encField(12345)},
	}, map[string]string{
		"X-Api-Key": demoAPIKey, "X-Sunset-Encrypted-Fields": "secret,nested.token",
	})
	if fieldResp.status != 200 {
		t.Fatalf("field encryption: %d %s", fieldResp.status, fieldResp.body)
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(fieldResp.json["body"].(string)), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["secret"] != "비밀값" ||
		decoded["nested"].(map[string]any)["token"].(float64) != 12345 {
		t.Fatalf("field decrypted body: %v", decoded)
	}

	// compress-then-encrypt
	var gzipBuffer bytes.Buffer
	gzipWriter := gzip.NewWriter(&gzipBuffer)
	_, _ = gzipWriter.Write([]byte(fmt.Sprintf(`{"big":%q}`, strings.Repeat("y", 2000))))
	_ = gzipWriter.Close()
	frame, err := encryptV2Frame(gzipBuffer.Bytes(), demoKeyBytes(), v2Aad("mode-optional", "demo-web"))
	if err != nil {
		t.Fatal(err)
	}
	gzipResp := env.rawRequest("POST", "/gw/mode-optional/echo", frame, map[string]string{
		"X-Api-Key": demoAPIKey, "Content-Type": v2ContentType,
		"X-Sunset-Encrypted": "v2", "X-Sunset-Content-Encoding": "gzip",
	})
	if gzipResp.status != 200 {
		t.Fatalf("gzip+encrypt: %d %s", gzipResp.status, gzipResp.body)
	}
	var bigBody map[string]any
	_ = json.Unmarshal([]byte(gzipResp.json["body"].(string)), &bigBody)
	if len(bigBody["big"].(string)) != 2000 {
		t.Fatalf("gzip body length: %v", bigBody)
	}

	big := env.request("GET", "/gw/mode-optional/big", nil, map[string]string{
		"X-Api-Key": demoAPIKey, "Accept-Encoding": "gzip",
	})
	if big.headers.Get("Content-Encoding") != "gzip" {
		t.Fatalf("response gzip expected: %v", big.headers)
	}
	gunzipped, err := gunzipBytes(big.body, 32*1024*1024)
	if err != nil || !strings.Contains(string(gunzipped), strings.Repeat("x", 100)) {
		t.Fatalf("gunzip response: %v", err)
	}
	small := env.request("GET", "/gw/mode-optional/echo", nil, map[string]string{
		"X-Api-Key": demoAPIKey, "Accept-Encoding": "gzip",
	})
	if small.headers.Get("Content-Encoding") != "" {
		t.Fatalf("small response must not gzip: %v", small.headers)
	}
}

func TestSessionRateLimitMultipart(t *testing.T) {
	env := setupEnv(t)
	session := env.request("POST", "/gw/_session", nil, env.demoHeaders())
	if session.status != 200 || session.json["sessionToken"] == "" {
		t.Fatalf("session: %d %s", session.status, session.body)
	}
	sessionToken := session.json["sessionToken"].(string)
	expiresAt, err := time.Parse(time.RFC3339Nano, session.json["expiresAt"].(string))
	if err != nil || !expiresAt.After(time.Now()) {
		t.Fatalf("session expiry: %v", session.json)
	}

	routes := env.request("GET", "/api/routes?q=echo", nil, env.adminHeaders())
	echoRoute := routes.json["items"].([]any)[0].(map[string]any)
	env.request("PUT", "/api/routes/"+echoRoute["id"].(string),
		map[string]any{"sessionRequired": true}, env.adminHeaders())
	without := env.request("GET", "/gw/echo/echo", nil, env.demoHeaders())
	if without.status != 401 || errorCode(without) != "SESSION_REQUIRED" {
		t.Fatalf("session required: %d %s", without.status, without.body)
	}
	withSession := env.request("GET", "/gw/echo/echo", nil, map[string]string{
		"X-Api-Key": demoAPIKey, "X-Session-Token": sessionToken,
	})
	if withSession.status != 200 {
		t.Fatalf("with session: %d %s", withSession.status, withSession.body)
	}
	env.request("PUT", "/api/routes/"+echoRoute["id"].(string),
		map[string]any{"sessionRequired": false}, env.adminHeaders())

	env.createRoute(t, "limited", map[string]any{
		"authRequired": false, "rateLimitPerMinute": 2,
	})
	for i := 0; i < 2; i++ {
		if resp := env.request("GET", "/gw/limited/echo", nil, nil); resp.status != 200 {
			t.Fatalf("limited %d: %d", i, resp.status)
		}
	}
	third := env.request("GET", "/gw/limited/echo", nil, nil)
	if third.status != 429 || errorCode(third) != "RATE_LIMITED" ||
		third.headers.Get("Retry-After") == "" {
		t.Fatalf("rate limited: %d %s", third.status, third.body)
	}

	boundary := "----sunsettest"
	payload := strings.Join([]string{
		"--" + boundary,
		`Content-Disposition: form-data; name="title"`,
		"", "제목값",
		"--" + boundary,
		`Content-Disposition: form-data; name="file"; filename="hello.txt"`,
		"Content-Type: text/plain",
		"", "file-content-streamed",
		"--" + boundary + "--", "",
	}, "\r\n")
	upload := env.rawRequest("POST", "/gw/echo/files", payload, map[string]string{
		"X-Api-Key": demoAPIKey, "Content-Type": "multipart/form-data; boundary=" + boundary,
	})
	if upload.status != 200 ||
		!strings.Contains(upload.json["body"].(string), "file-content-streamed") ||
		!strings.Contains(upload.json["body"].(string), "제목값") {
		t.Fatalf("multipart: %d %s", upload.status, upload.body)
	}
	badExt := env.rawRequest("POST", "/gw/echo/files",
		strings.Replace(payload, "hello.txt", "evil.exe", 1), map[string]string{
			"X-Api-Key": demoAPIKey, "Content-Type": "multipart/form-data; boundary=" + boundary,
		})
	if badExt.status != 400 || errorCode(badExt) != "UPLOAD_EXTENSION_NOT_ALLOWED" {
		t.Fatalf("bad extension: %d %s", badExt.status, badExt.body)
	}

	env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"upload.maxBytes": 10},
	}, env.adminHeaders())
	tooLarge := env.rawRequest("POST", "/gw/echo/files", payload, map[string]string{
		"X-Api-Key": demoAPIKey, "Content-Type": "multipart/form-data; boundary=" + boundary,
	})
	env.request("PUT", "/api/settings", map[string]any{
		"values": map[string]any{"upload.maxBytes": 10 * 1024 * 1024},
	}, env.adminHeaders())
	if tooLarge.status != 413 || errorCode(tooLarge) != "UPLOAD_TOO_LARGE" {
		t.Fatalf("upload too large: %d %s", tooLarge.status, tooLarge.body)
	}

	download := env.request("GET", "/gw/echo/download", nil, env.demoHeaders())
	if download.status != 200 || string(download.body) != "download-body" {
		t.Fatalf("download: %d %s", download.status, download.body)
	}
}

func gzipForTest(t *testing.T, data []byte) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

// 표준 Content-Encoding: gzip 요청은 전용 헤더 없이도 게이트웨이가 해제해
// 평문으로 업스트림에 전달하고, 해제 후에는 표기를 제거해야 합니다.
func TestStandardContentEncodingGzip(t *testing.T) {
	env := setupEnv(t)
	env.createRoute(t, "gzip-std", map[string]any{"encryptionMode": "optional"})
	jsonHeaders := map[string]string{
		"X-Api-Key": demoAPIKey, "Content-Type": "application/json",
		"Content-Encoding": "gzip",
	}

	// 평문 JSON + 표준 gzip
	plain := env.rawRequest("POST", "/gw/gzip-std/echo",
		gzipForTest(t, []byte(`{"hello":"표준 gzip"}`)), jsonHeaders)
	if plain.status != 200 || plain.json["body"] != `{"hello":"표준 gzip"}` {
		t.Fatalf("standard gzip plain: %d %s", plain.status, plain.body)
	}
	if plain.json["contentEncoding"] != nil {
		t.Fatalf("content-encoding must be stripped upstream: %s", plain.body)
	}
	if plain.json["contentType"] != "application/json" {
		t.Fatalf("content-type must be preserved: %s", plain.body)
	}

	// 겹친 표준 gzip(gzip, gzip)도 층수만큼 해제합니다.
	double := env.rawRequest("POST", "/gw/gzip-std/echo",
		gzipForTest(t, gzipForTest(t, []byte(`{"n":2}`))),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": "application/json",
			"Content-Encoding": "gzip, gzip"})
	if double.status != 200 || double.json["body"] != `{"n":2}` ||
		double.json["contentEncoding"] != nil {
		t.Fatalf("double gzip: %d %s", double.status, double.body)
	}

	// 깨진 gzip은 평문·필드·암호문·멀티파트 모두 400입니다.
	broken := []byte("this is not gzip")
	for name, headers := range map[string]map[string]string{
		"plain": jsonHeaders,
		"field": {"X-Api-Key": demoAPIKey, "Content-Type": "application/json",
			"Content-Encoding": "gzip", "X-Sunset-Encrypted-Fields": "secret"},
		"v2": {"X-Api-Key": demoAPIKey, "Content-Type": v2ContentType,
			"Content-Encoding": "gzip", "X-Sunset-Encrypted": "v2"},
		"multipart": {"X-Api-Key": demoAPIKey,
			"Content-Type":     "multipart/form-data; boundary=----sunsettest",
			"Content-Encoding": "gzip"},
	} {
		resp := env.rawRequest("POST", "/gw/gzip-std/echo", broken, headers)
		if resp.status != 400 || errorCode(resp) != "CONTENT_ENCODING_INVALID" {
			t.Fatalf("broken gzip %s: %d %s", name, resp.status, resp.body)
		}
	}

	// 필드 암호화 JSON + 표준 gzip(바깥층)
	secretFrame, err := encryptV2Frame([]byte(`"비밀값"`), demoKeyBytes(),
		v2Aad("gzip-std", "demo-web"))
	if err != nil {
		t.Fatal(err)
	}
	fieldBody, _ := marshalNoEscape(map[string]any{
		"name":   "홍길동",
		"secret": map[string]any{"$enc": base64.RawURLEncoding.EncodeToString(secretFrame)},
	})
	field := env.rawRequest("POST", "/gw/gzip-std/echo", gzipForTest(t, fieldBody),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": "application/json",
			"Content-Encoding": "gzip", "X-Sunset-Encrypted-Fields": "secret"})
	if field.status != 200 || field.json["contentEncoding"] != nil {
		t.Fatalf("field+gzip: %d %s", field.status, field.body)
	}
	var fieldDecoded map[string]any
	if err := json.Unmarshal([]byte(field.json["body"].(string)), &fieldDecoded); err != nil ||
		fieldDecoded["secret"] != "비밀값" || fieldDecoded["name"] != "홍길동" {
		t.Fatalf("field+gzip body: %v %s", err, field.body)
	}

	// v2 암호문 바깥층 표준 gzip(전용 헤더 없음)
	frame, err := encryptV2Frame([]byte(`{"outer":true}`), demoKeyBytes(),
		v2Aad("gzip-std", "demo-web"))
	if err != nil {
		t.Fatal(err)
	}
	outer := env.rawRequest("POST", "/gw/gzip-std/echo", gzipForTest(t, frame),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": v2ContentType,
			"Content-Encoding": "gzip", "X-Sunset-Encrypted": "v2"})
	if outer.status != 200 || outer.json["body"] != `{"outer":true}` ||
		outer.json["contentEncoding"] != nil {
		t.Fatalf("v2 outer gzip: %d %s", outer.status, outer.body)
	}

	// 안쪽 전용 gzip + 바깥 표준 gzip 동시 적용
	innerFrame, err := encryptV2Frame(
		gzipForTest(t, []byte(`{"both":true}`)), demoKeyBytes(), v2Aad("gzip-std", "demo-web"))
	if err != nil {
		t.Fatal(err)
	}
	both := env.rawRequest("POST", "/gw/gzip-std/echo", gzipForTest(t, innerFrame),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": v2ContentType,
			"Content-Encoding": "gzip", "X-Sunset-Encrypted": "v2",
			"X-Sunset-Content-Encoding": "gzip"})
	if both.status != 200 || both.json["body"] != `{"both":true}` ||
		both.json["contentEncoding"] != nil {
		t.Fatalf("v2 inner+outer gzip: %d %s", both.status, both.body)
	}

	// v1 봉투 바깥층 표준 gzip
	envelope, err := encryptBody([]byte(`{"v1":true}`), demoKeyBytes())
	if err != nil {
		t.Fatal(err)
	}
	envelopeJSON, _ := marshalNoEscape(envelope)
	v1 := env.rawRequest("POST", "/gw/gzip-std/echo", gzipForTest(t, envelopeJSON),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": "application/json",
			"Content-Encoding": "gzip", "X-Sunset-Encrypted": "aes-256-gcm"})
	if v1.status != 200 || v1.json["body"] != `{"v1":true}` ||
		v1.json["contentEncoding"] != nil {
		t.Fatalf("v1 outer gzip: %d %s", v1.status, v1.body)
	}

	// 멀티파트 + 표준 gzip
	boundary := "----sunsetgzip"
	payload := strings.Join([]string{
		"--" + boundary,
		`Content-Disposition: form-data; name="title"`,
		"", "제목값",
		"--" + boundary,
		`Content-Disposition: form-data; name="file"; filename="hello.txt"`,
		"Content-Type: text/plain",
		"", "gzip-multipart-content",
		"--" + boundary + "--", "",
	}, "\r\n")
	upload := env.rawRequest("POST", "/gw/gzip-std/files",
		gzipForTest(t, []byte(payload)),
		map[string]string{"X-Api-Key": demoAPIKey,
			"Content-Type":     "multipart/form-data; boundary=" + boundary,
			"Content-Encoding": "gzip"})
	if upload.status != 200 || upload.json["contentEncoding"] != nil ||
		!strings.Contains(upload.json["body"].(string), "gzip-multipart-content") ||
		!strings.Contains(upload.json["body"].(string), "제목값") {
		t.Fatalf("multipart+gzip: %d %s", upload.status, upload.body)
	}

	// 해제할 수 없는 인코딩의 평문은 표기까지 그대로 통과시킵니다.
	passthrough := env.rawRequest("POST", "/gw/gzip-std/echo", []byte("raw-br-body"),
		map[string]string{"X-Api-Key": demoAPIKey, "Content-Type": "text/plain",
			"Content-Encoding": "br"})
	if passthrough.status != 200 || passthrough.json["body"] != "raw-br-body" ||
		passthrough.json["contentEncoding"] != "br" {
		t.Fatalf("unsupported encoding passthrough: %d %s", passthrough.status, passthrough.body)
	}
}

func newTestServer(t *testing.T, app *App) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(app.handler())
	t.Cleanup(server.Close)
	return server
}

var _ = net.IPv4len
