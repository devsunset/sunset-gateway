package main

// 보안 재감사 회귀 테스트: 공격자 관점 케이스를 실제 HTTP 호출로 실행합니다.

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type secEnv struct {
	app       *App
	server    *httptest.Server
	upstream  *httptest.Server
	hits      *atomic.Int64
	lastURI   *atomic.Value
	lastHead  *atomic.Value
	adminID   string
	adminTok  string
	roleIDs   map[string]string
	clientKey string
}

func newSecEnv(t *testing.T) *secEnv {
	t.Helper()
	hits := &atomic.Int64{}
	lastURI := &atomic.Value{}
	lastURI.Store("")
	lastHead := &atomic.Value{}
	lastHead.Store(http.Header{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		lastURI.Store(r.URL.RequestURI())
		lastHead.Store(r.Header.Clone())
		body, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasPrefix(r.URL.Path, "/redirect"):
			w.Header().Set("Location", "http://169.254.169.254/latest/meta-data/")
			w.WriteHeader(302)
		case strings.HasPrefix(r.URL.Path, "/count"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"count":%d,"auth":%q}`, hits.Load(), r.Header.Get("Authorization"))
		case strings.HasPrefix(r.URL.Path, "/big"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":"` + strings.Repeat("x", 200000) + `"}`))
		default:
			w.Header().Set("Content-Type", "application/json")
			payload, _ := marshalNoEscape(map[string]any{
				"ok": true, "url": r.URL.RequestURI(), "body": string(body),
				"auth": r.Header.Get("Authorization"),
				"xff":  r.Header.Get("X-Forwarded-For"),
				"xri":  r.Header.Get("X-Real-Ip"),
				"xsun": r.Header.Get("X-Sunset-Admin"),
			})
			_, _ = w.Write(payload)
		}
	}))
	t.Cleanup(upstream.Close)

	cfg := Config{
		Port: 8280, Host: "127.0.0.1",
		JWTSecret: "security-test-secret-at-least-32-chars", JWTExpiresIn: "8h",
		JWTIssuer: "sunset-gateway", JWTAudience: "sunset-gateway-console",
		AdminUsername: "admin", SeedDemo: false,
		SampleServiceURL: upstream.URL, LogLevel: "silent",
		CORSOrigins:    []string{"https://console.example", "null"},
		BodyLimitBytes: 64 * 1024,
	}
	app, err := buildApp(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { app.close(context.Background()) })
	env := &secEnv{
		app: app, upstream: upstream, hits: hits, lastURI: lastURI, lastHead: lastHead,
		roleIDs: map[string]string{},
	}
	env.server = httptest.NewServer(app.handler())
	t.Cleanup(env.server.Close)

	roles, _ := listTyped[RoleDoc](context.Background(), app.Store, "roles")
	for _, role := range roles {
		env.roleIDs[role.Name] = role.ID
	}
	env.adminID, env.adminTok = env.insertUser(t, "admin", []string{"SUPER_ADMIN"}, false)
	env.clientKey = "sg_security_test_key_0123456789"
	env.insertClient(t, "app-a", env.clientKey, []string{})
	return env
}

func (e *secEnv) insertUser(t *testing.T, username string, roleNames []string, mustChange bool) (string, string) {
	t.Helper()
	var roleIDs []string
	for _, name := range roleNames {
		roleIDs = append(roleIDs, e.roleIDs[name])
	}
	hash, err := hashPassword("password-1234")
	if err != nil {
		t.Fatal(err)
	}
	now := nowIso()
	user := UserDoc{
		ID: newID(), Username: username, DisplayName: username, PasswordHash: hash,
		RoleIDs: roleIDs, Enabled: true, MustChangePassword: mustChange,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := putTyped(context.Background(), e.app.Store, "users", user.ID, user); err != nil {
		t.Fatal(err)
	}
	token, err := signToken(e.app.Config, &user)
	if err != nil {
		t.Fatal(err)
	}
	return user.ID, token
}

func (e *secEnv) insertRole(t *testing.T, name string, perms []string) string {
	t.Helper()
	now := nowIso()
	role := RoleDoc{ID: newID(), Name: name, Permissions: perms, CreatedAt: now, UpdatedAt: now}
	if err := putTyped(context.Background(), e.app.Store, "roles", role.ID, role); err != nil {
		t.Fatal(err)
	}
	e.roleIDs[name] = role.ID
	return role.ID
}

func (e *secEnv) insertClient(t *testing.T, appID, apiKey string, allowed []string) string {
	t.Helper()
	now := nowIso()
	client := ClientDoc{
		ID: newID(), Name: appID, AppID: appID, Enabled: true,
		AllowedRouteSlugs: allowed, RateLimitPerMinute: 10000,
		APIKeys:              []APIKeyDoc{{ID: newID(), Prefix: apiKey[:12], Hash: sha256Hex(apiKey), CreatedAt: now}},
		EncryptionKeyVersion: intPtr(0), CreatedAt: now, UpdatedAt: now,
	}
	if err := putTyped(context.Background(), e.app.Store, "clients", client.ID, client); err != nil {
		t.Fatal(err)
	}
	e.app.Snapshot.Invalidate()
	return client.ID
}

func (e *secEnv) insertRoute(t *testing.T, slug string, mutate func(*RouteDoc)) RouteDoc {
	t.Helper()
	now := nowIso()
	route := RouteDoc{
		ID: newID(), Slug: slug, Name: slug, UpstreamURL: e.upstream.URL,
		Methods:      []string{"GET", "POST", "PUT", "PATCH", "DELETE"},
		AuthRequired: true, EncryptionMode: strPtr("optional"),
		CacheTTLSeconds: intPtr(0), CompressResponse: boolPtr(true),
		RateLimitPerMinute: 10000, TimeoutMs: 5000, StripPrefix: true, Enabled: true,
		Tags: []string{}, Headers: map[string]string{}, HealthPath: "/health",
		LastHealthStatus: "unknown", CreatedAt: now, UpdatedAt: now,
	}
	if mutate != nil {
		mutate(&route)
	}
	if err := putTyped(context.Background(), e.app.Store, "routes", route.ID, route); err != nil {
		t.Fatal(err)
	}
	e.app.Snapshot.Invalidate()
	return route
}

func (e *secEnv) do(method, path string, payload any, headers map[string]string) testResponse {
	var reader io.Reader
	switch v := payload.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(v)
	case string:
		reader = strings.NewReader(v)
	default:
		raw, _ := marshalNoEscape(v)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, e.server.URL+path, reader)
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
	client := &http.Client{
		Transport:     &http.Transport{DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := client.Do(req)
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	out := testResponse{status: resp.StatusCode, headers: resp.Header, body: body}
	_ = json.Unmarshal(body, &out.json)
	return out
}

func (e *secEnv) admin() map[string]string {
	return map[string]string{"Authorization": "Bearer " + e.adminTok}
}

func forgeJWT(secret string, header, claims map[string]any) string {
	h, _ := marshalNoEscape(header)
	c, _ := marshalNoEscape(claims)
	input := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(c)
	if secret == "" {
		return input + "."
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(input))
	return input + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func TestSecurityAuthAttacks(t *testing.T) {
	env := newSecEnv(t)
	env.insertRoute(t, "secure", nil)
	key := map[string]string{"X-Api-Key": env.clientKey}

	if resp := env.do("GET", "/gw/secure/echo", nil, nil); resp.status != 401 {
		t.Fatalf("no api key: %d", resp.status)
	}
	if resp := env.do("GET", "/gw/secure/echo", nil, map[string]string{"X-Api-Key": "sg_forged"}); resp.status != 401 {
		t.Fatalf("forged api key: %d", resp.status)
	}
	// 폐기된 키: 클라이언트에서 키 제거 후 재사용
	revokedID := env.insertClient(t, "app-revoked", "sg_revoked_key_0123456789ab", []string{})
	client, _ := getTyped[ClientDoc](context.Background(), env.app.Store, "clients", revokedID)
	client.APIKeys = nil
	_ = putTyped(context.Background(), env.app.Store, "clients", revokedID, *client)
	env.app.Snapshot.Invalidate()
	if resp := env.do("GET", "/gw/secure/echo", nil, map[string]string{"X-Api-Key": "sg_revoked_key_0123456789ab"}); resp.status != 401 {
		t.Fatalf("revoked api key: %d", resp.status)
	}
	if resp := env.do("GET", "/gw/secure/echo", nil, key); resp.status != 200 {
		t.Fatalf("valid api key: %d %s", resp.status, resp.body)
	}

	// 세션: 타 클라이언트 토큰 재사용, API 키 없는 세션 전용 라우트
	env.insertRoute(t, "sessroute", func(r *RouteDoc) { r.SessionRequired = true })
	env.insertRoute(t, "sessopen", func(r *RouteDoc) { r.AuthRequired = false; r.SessionRequired = true })
	session := env.do("POST", "/gw/_session", nil, key)
	if session.status != 200 {
		t.Fatalf("session create: %d %s", session.status, session.body)
	}
	sessTok := session.json["sessionToken"].(string)
	otherKey := "sg_other_client_key_012345678"
	env.insertClient(t, "app-b", otherKey, []string{})
	if resp := env.do("GET", "/gw/sessroute/echo", nil, map[string]string{
		"X-Api-Key": otherKey, "X-Session-Token": sessTok,
	}); resp.status != 401 {
		t.Fatalf("cross-client session reuse: %d %s", resp.status, resp.body)
	}
	if resp := env.do("GET", "/gw/sessopen/echo", nil, map[string]string{
		"X-Session-Token": sessTok,
	}); resp.status != 401 {
		t.Fatalf("session without api key binding: %d %s", resp.status, resp.body)
	}
	if resp := env.do("GET", "/gw/sessroute/echo", nil, map[string]string{
		"X-Api-Key": env.clientKey, "X-Session-Token": "sess_forged",
	}); resp.status != 401 {
		t.Fatalf("forged session: %d", resp.status)
	}
	// 만료 세션
	_ = env.app.Kv.Set(context.Background(), "session:sess_expired", `{"clientId":"x"}`, 0.001)
	time.Sleep(20 * time.Millisecond)
	if resp := env.do("GET", "/gw/sessroute/echo", nil, map[string]string{
		"X-Api-Key": env.clientKey, "X-Session-Token": "sess_expired",
	}); resp.status != 401 {
		t.Fatalf("expired session: %d", resp.status)
	}

	// JWT 위조 일체
	now := time.Now().Unix()
	baseClaims := map[string]any{
		"sub": env.adminID, "username": "admin", "iat": now, "exp": now + 3600,
		"iss": "sunset-gateway", "aud": "sunset-gateway-console",
	}
	secret := env.app.Config.JWTSecret
	cases := map[string]string{
		"alg none":     forgeJWT("", map[string]any{"alg": "none", "typ": "JWT"}, baseClaims),
		"wrong secret": forgeJWT("attacker-secret", map[string]any{"alg": "HS256", "typ": "JWT"}, baseClaims),
		"expired": forgeJWT(secret, map[string]any{"alg": "HS256"}, func() map[string]any {
			c := map[string]any{}
			for k, v := range baseClaims {
				c[k] = v
			}
			c["exp"] = now - 10
			c["iat"] = now - 3700
			return c
		}()),
		"no exp": forgeJWT(secret, map[string]any{"alg": "HS256"}, func() map[string]any {
			c := map[string]any{}
			for k, v := range baseClaims {
				if k != "exp" {
					c[k] = v
				}
			}
			return c
		}()),
		"wrong iss": forgeJWT(secret, map[string]any{"alg": "HS256"}, func() map[string]any {
			c := map[string]any{}
			for k, v := range baseClaims {
				c[k] = v
			}
			c["iss"] = "evil"
			return c
		}()),
		"wrong aud": forgeJWT(secret, map[string]any{"alg": "HS256"}, func() map[string]any {
			c := map[string]any{}
			for k, v := range baseClaims {
				c[k] = v
			}
			c["aud"] = "other"
			return c
		}()),
	}
	// 서명 변조
	valid := env.adminTok
	parts := strings.Split(valid, ".")
	sig := []byte(parts[2])
	if sig[0] == 'A' {
		sig[0] = 'B'
	} else {
		sig[0] = 'A'
	}
	cases["tampered signature"] = parts[0] + "." + parts[1] + "." + string(sig)
	// 중복 키 클레임 (파서 차이 악용)
	dupClaims := fmt.Sprintf(`{"sub":"attacker","sub":%q,"username":"admin","iat":%d,"exp":%d,"iss":"sunset-gateway","aud":"sunset-gateway-console"}`,
		env.adminID, now, now+3600)
	dupInput := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte(dupClaims))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(dupInput))
	cases["duplicate claim keys"] = dupInput + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))

	for name, token := range cases {
		resp := env.do("GET", "/api/routes", nil, map[string]string{"Authorization": "Bearer " + token})
		if resp.status != 401 {
			t.Fatalf("jwt %s must be rejected: %d %s", name, resp.status, resp.body)
		}
	}
	// 쿠키 변조
	resp := env.do("GET", "/api/routes", nil, map[string]string{"Cookie": "sunset_token=" + cases["alg none"]})
	if resp.status != 401 {
		t.Fatalf("tampered cookie: %d", resp.status)
	}

	// 비밀번호 변경 강제 우회 시도
	_, mustTok := env.insertUser(t, "mustchange", []string{"SUPER_ADMIN"}, true)
	mustHeaders := map[string]string{"Authorization": "Bearer " + mustTok}
	for _, path := range []string{"/api/routes", "/api/routes/", "/api//routes", "/api/users", "/api/settings"} {
		if resp := env.do("GET", path, nil, mustHeaders); resp.status == 200 {
			t.Fatalf("must-change bypass via %s: %d", path, resp.status)
		}
	}
	if resp := env.do("POST", "/api/routes", map[string]any{
		"slug": "bypass", "name": "x", "upstreamUrl": env.upstream.URL,
	}, mustHeaders); resp.status == 201 {
		t.Fatalf("must-change create route bypass: %s", resp.body)
	}

	// 비밀번호 변경 후 옛 토큰 폐기, 로그아웃 후 토큰 폐기
	_, userTok := env.insertUser(t, "revoke-me", []string{"VIEWER"}, false)
	userHeaders := map[string]string{"Authorization": "Bearer " + userTok}
	changed := env.do("POST", "/api/auth/change-password", map[string]string{
		"currentPassword": "password-1234", "newPassword": "new-password-5678",
	}, userHeaders)
	if changed.status != 200 {
		t.Fatalf("change password: %d %s", changed.status, changed.body)
	}
	if resp := env.do("GET", "/api/auth/me", nil, userHeaders); resp.status != 401 {
		t.Fatalf("old token after password change must be revoked: %d", resp.status)
	}
	login := env.do("POST", "/api/auth/login", map[string]string{
		"username": "revoke-me", "password": "new-password-5678",
	}, nil)
	if login.status != 200 {
		t.Fatalf("relogin: %d %s", login.status, login.body)
	}
	newHeaders := map[string]string{"Authorization": "Bearer " + login.json["token"].(string)}
	env.do("POST", "/api/auth/logout", nil, newHeaders)
	if resp := env.do("GET", "/api/auth/me", nil, newHeaders); resp.status != 401 {
		t.Fatalf("token after logout must be revoked: %d", resp.status)
	}
}

func TestSecurityPrivilegeEscalation(t *testing.T) {
	env := newSecEnv(t)
	_, viewerTok := env.insertUser(t, "viewer-sec", []string{"VIEWER"}, false)
	viewer := map[string]string{"Authorization": "Bearer " + viewerTok}
	for _, attempt := range []struct{ method, path string }{
		{"POST", "/api/routes"}, {"POST", "/api/users"}, {"PUT", "/api/settings"},
		{"POST", "/api/admin/import"}, {"GET", "/api/admin/export"},
		{"POST", "/api/clients"}, {"POST", "/api/roles"},
	} {
		resp := env.do(attempt.method, attempt.path, map[string]any{}, viewer)
		if resp.status != 403 {
			t.Fatalf("viewer %s %s: %d %s", attempt.method, attempt.path, resp.status, resp.body)
		}
	}

	// users:manage만 가진 역할의 자기 승격·최고 관리자 비밀번호 초기화
	env.insertRole(t, "USER_MGR", []string{"users:view", "users:manage"})
	mgrID, mgrTok := env.insertUser(t, "usermgr", []string{"USER_MGR"}, false)
	mgr := map[string]string{"Authorization": "Bearer " + mgrTok}
	if resp := env.do("PUT", "/api/users/"+mgrID, map[string]any{
		"roles": []string{"SUPER_ADMIN"},
	}, mgr); resp.status != 403 {
		t.Fatalf("self role escalation: %d %s", resp.status, resp.body)
	}
	if resp := env.do("POST", "/api/users/"+env.adminID+"/reset-password", map[string]any{
		"newPassword": "attacker-password",
	}, mgr); resp.status != 403 {
		t.Fatalf("reset super admin password: %d %s", resp.status, resp.body)
	}
	if resp := env.do("POST", "/api/users", map[string]any{
		"username": "eviladmin", "displayName": "evil", "password": "evil-password",
		"roles": []string{"SUPER_ADMIN"},
	}, mgr); resp.status != 403 {
		t.Fatalf("create super admin: %d %s", resp.status, resp.body)
	}
	if resp := env.do("DELETE", "/api/users/"+env.adminID, nil, mgr); resp.status != 403 {
		t.Fatalf("delete super admin: %d", resp.status)
	}

	// roles:manage만 가진 역할이 자기 역할에 전체 권한 부여
	roleID := env.insertRole(t, "ROLE_MGR", []string{"roles:view", "roles:manage"})
	_, roleMgrTok := env.insertUser(t, "rolemgr", []string{"ROLE_MGR"}, false)
	roleMgr := map[string]string{"Authorization": "Bearer " + roleMgrTok}
	if resp := env.do("PUT", "/api/roles/"+roleID, map[string]any{
		"permissions": allPermissions(),
	}, roleMgr); resp.status != 403 {
		t.Fatalf("role self escalation: %d %s", resp.status, resp.body)
	}
	if resp := env.do("POST", "/api/roles", map[string]any{
		"name": "EVIL_ROLE", "permissions": allPermissions(),
	}, roleMgr); resp.status != 403 {
		t.Fatalf("create all-permission role: %d %s", resp.status, resp.body)
	}

	// settings:manage만으로 import를 통한 역할 탈취
	env.insertRole(t, "SETTINGS_MGR", []string{"settings:view", "settings:manage"})
	_, settingsTok := env.insertUser(t, "settingsmgr", []string{"SETTINGS_MGR"}, false)
	settingsMgr := map[string]string{"Authorization": "Bearer " + settingsTok}
	if resp := env.do("POST", "/api/admin/import", map[string]any{
		"roles": []any{map[string]any{"name": "SETTINGS_MGR", "permissions": allPermissions()}},
	}, settingsMgr); resp.status != 403 {
		t.Fatalf("import role escalation: %d %s", resp.status, resp.body)
	}
	if resp := env.do("POST", "/api/admin/import", map[string]any{
		"routes": []any{map[string]any{
			"slug": "imported-evil", "name": "x", "upstreamUrl": "http://169.254.169.254",
		}},
	}, settingsMgr); resp.status != 403 && resp.status != 400 {
		t.Fatalf("import route without routes:manage: %d %s", resp.status, resp.body)
	}

	// 마지막 최고 관리자의 역할 제거로 잠금
	if resp := env.do("PUT", "/api/users/"+env.adminID, map[string]any{
		"roles": []string{"VIEWER"},
	}, env.admin()); resp.status != 409 {
		t.Fatalf("remove last super admin role: %d %s", resp.status, resp.body)
	}
}

func TestSecuritySSRFAndPathTraversal(t *testing.T) {
	env := newSecEnv(t)
	// allowPrivate 기본 true여도 메타데이터/링크로컬은 항상 차단
	for _, raw := range []string{
		"http://169.254.169.254/latest/meta-data",
		"http://[fd00:ec2::254]/",
		"http://100.100.100.200/",
		"http://0.0.0.0/",
		"http://[::]/",
		"https://good.example@169.254.169.254/",
		"http://169.254.169.254%09@good.example/",
		"http://good.example#@169.254.169.254/",
		"gopher://169.254.169.254/",
		"http://good.example/?next=http://169.254.169.254",
	} {
		if _, err := validateUpstreamURLResolved(context.Background(), raw, true); err == nil {
			t.Fatalf("SSRF URL must be blocked even allowPrivate: %s", raw)
		}
	}
	for _, raw := range []string{
		"http://localhost:8281/", "http://localhost.:8281/", "http://127.0.0.1/",
		"http://[::1]/", "http://10.0.0.5/", "http://192.168.1.1/", "http://172.16.0.1/",
		"http://[fe80::1]/", "http://[fd12::1]/", "http://2130706433/", "http://0x7f000001/",
	} {
		if _, err := validateUpstreamURLResolved(context.Background(), raw, false); err == nil {
			t.Fatalf("private SSRF URL must be blocked: %s", raw)
		}
	}
	// 라우트 생성으로도 메타데이터 등록 불가
	resp := env.do("POST", "/api/routes", map[string]any{
		"slug": "metadata", "name": "meta", "upstreamUrl": "http://169.254.169.254",
	}, env.admin())
	if resp.status != 400 {
		t.Fatalf("metadata route create: %d %s", resp.status, resp.body)
	}
	// healthPath 탈출
	resp = env.do("POST", "/api/routes", map[string]any{
		"slug": "healthtrav", "name": "x", "upstreamUrl": env.upstream.URL,
		"healthPath": "/%2e%2e/admin",
	}, env.admin())
	if resp.status != 400 {
		t.Fatalf("healthPath traversal: %d %s", resp.status, resp.body)
	}
	resp = env.do("POST", "/api/routes", map[string]any{
		"slug": "pathtrav", "name": "x", "upstreamUrl": env.upstream.URL,
		"upstreamPath": "/api/%2e%2e/admin",
	}, env.admin())
	if resp.status != 400 {
		t.Fatalf("upstreamPath traversal: %d %s", resp.status, resp.body)
	}

	// 프록시 경로 탈출: 업스트림에 정규화된 탈출 경로가 닿으면 안 됨
	env.insertRoute(t, "trav", func(r *RouteDoc) { r.UpstreamPath = "/api/v1" })
	key := map[string]string{"X-Api-Key": env.clientKey}
	before := env.hits.Load()
	for _, path := range []string{
		"/gw/trav/%2e%2e/%2e%2e/admin",
		"/gw/trav/..%2f..%2fadmin",
		"/gw/trav/%2e%2e%5cadmin",
		"/gw/trav//admin",
		"/gw/trav/%252e%252e/admin",
		"/gw/../api/users",
		"/gw/%2e%2e/api/users",
	} {
		resp := env.do("GET", path, nil, key)
		if resp.status == 200 && strings.Contains(string(resp.body), "/admin") {
			t.Fatalf("path traversal reached upstream: %s -> %s", path, resp.body)
		}
	}
	if uri := env.lastURI.Load().(string); strings.Contains(uri, "..") {
		t.Fatalf("upstream saw traversal URI: %s", uri)
	}
	_ = before

	// 리다이렉트 경유 SSRF: 따라가지 않고 302 그대로
	env.insertRoute(t, "redir", nil)
	resp = env.do("GET", "/gw/redir/redirect", nil, key)
	if resp.status != 302 {
		t.Fatalf("redirect must not be followed: %d %s", resp.status, resp.body)
	}

	// DNS 이름이 사설로 해석되는 경우 다이얼 단계에서 차단 (검증 우회 가정)
	env.app.Settings.Update(context.Background(), map[string]any{"gateway.allowPrivateUpstream": false})
	env.insertRoute(t, "rebind", func(r *RouteDoc) {
		r.UpstreamURL = "http://localhost:" + strings.TrimPrefix(env.upstream.URL, "http://127.0.0.1:")
	})
	before = env.hits.Load()
	resp = env.do("GET", "/gw/rebind/echo", nil, key)
	if resp.status == 200 || env.hits.Load() != before {
		t.Fatalf("dial guard must block localhost when allowPrivate=false: %d hits %d->%d",
			resp.status, before, env.hits.Load())
	}
	env.app.Settings.Update(context.Background(), map[string]any{"gateway.allowPrivateUpstream": true})
}

func TestSecurityInjectionAndLimits(t *testing.T) {
	env := newSecEnv(t)
	env.insertRoute(t, "inj", nil)
	key := map[string]string{"X-Api-Key": env.clientKey}
	env.do("GET", "/gw/inj/echo", nil, key)

	// SQL 인젝션 형태 검색·정렬 (파라미터 바인딩/인메모리 필터라 무해해야 함)
	for _, path := range []string{
		"/api/logs?q=%27%20OR%201%3D1--",
		"/api/logs?sort=createdAt%3BDROP%20TABLE%20users&order=asc",
		"/api/users?q=%27%20UNION%20SELECT%20passwordHash%20FROM%20users--",
		"/api/logs?routeSlug=inj%27%20OR%20%271%27%3D%271",
	} {
		resp := env.do("GET", path, nil, env.admin())
		if resp.status != 200 || strings.Contains(string(resp.body), "passwordHash") {
			t.Fatalf("injection probe %s: %d %s", path, resp.status, resp.body)
		}
	}
	// 페이지 오버플로 패닉 방지
	resp := env.do("GET", "/api/logs?page=9223372036854775807&pageSize=100", nil, env.admin())
	if resp.status != 200 {
		t.Fatalf("page overflow: %d", resp.status)
	}

	// JSON 중복 키·뒤따르는 데이터·잘못된 Content-Type
	dup := env.do("POST", "/api/auth/login",
		`{"username":"admin","username":"viewer","password":"password-1234"}`,
		map[string]string{"Content-Type": "application/json"})
	if dup.status != 400 {
		t.Fatalf("duplicate JSON keys: %d %s", dup.status, dup.body)
	}
	trailing := env.do("POST", "/api/auth/login",
		`{"username":"admin","password":"password-1234"} {"extra":true}`,
		map[string]string{"Content-Type": "application/json"})
	if trailing.status != 400 {
		t.Fatalf("trailing JSON data: %d %s", trailing.status, trailing.body)
	}
	simple := env.do("POST", "/api/routes",
		`{"slug":"csrf","name":"x","upstreamUrl":"`+env.upstream.URL+`"}`,
		map[string]string{"Authorization": "Bearer " + env.adminTok, "Content-Type": "text/plain"})
	if simple.status != 415 {
		t.Fatalf("admin API must require JSON content type: %d %s", simple.status, simple.body)
	}

	// 커스텀 헤더 인젝션
	for name, headers := range map[string]map[string]any{
		"crlf-value": {"x-custom": "ok\r\nInjected: evil"},
		"bad-name":   {"x custom": "ok"},
		"forwarded":  {"x-real-ip": "127.0.0.1"},
	} {
		resp := env.do("POST", "/api/routes", map[string]any{
			"slug": "hdr-" + name, "name": "x", "upstreamUrl": env.upstream.URL, "headers": headers,
		}, env.admin())
		if resp.status != 400 {
			t.Fatalf("header injection %s: %d %s", name, resp.status, resp.body)
		}
	}
	// 클라이언트 헤더 위조가 업스트림에 그대로 닿으면 안 됨
	resp = env.do("GET", "/gw/inj/echo", nil, map[string]string{
		"X-Api-Key": env.clientKey, "X-Real-Ip": "127.0.0.1",
		"X-Forwarded-For": "203.0.113.99", "X-Sunset-Admin": "true",
	})
	if resp.json["xri"] != "" && resp.json["xri"] != nil {
		t.Fatalf("x-real-ip spoof forwarded: %s", resp.body)
	}
	if resp.json["xff"] == "203.0.113.99" {
		t.Fatalf("x-forwarded-for spoof forwarded: %s", resp.body)
	}
	if resp.json["xsun"] != "" && resp.json["xsun"] != nil {
		t.Fatalf("x-sunset spoof forwarded: %s", resp.body)
	}

	// CSV 수식 인젝션
	env.do("GET", "/gw/inj/=2+5+cmd", nil, key)
	csv := env.do("GET", "/api/logs/export?format=csv", nil, env.admin())
	if strings.Contains(string(csv.body), ",=2+5") {
		t.Fatalf("csv formula injection: %s", csv.body)
	}

	// 메트릭 라벨 인젝션·카디널리티
	env.do("GET", "/gw/%22%0Afake_metric%201/echo", nil, key)
	metrics := env.do("GET", "/metrics", nil, nil)
	if strings.Contains(string(metrics.body), "\nfake_metric") {
		t.Fatalf("metrics label injection: %s", metrics.body)
	}

	// 멀티파트: 텍스트 필드 무제한, 파일명 탈출
	env.app.Settings.Update(context.Background(), map[string]any{"upload.maxBytes": float64(1024)})
	boundary := "----secboundary"
	bigField := strings.Join([]string{
		"--" + boundary, `Content-Disposition: form-data; name="blob"`, "",
		strings.Repeat("A", 5000), "--" + boundary + "--", "",
	}, "\r\n")
	resp = env.do("POST", "/gw/inj/files", bigField, map[string]string{
		"X-Api-Key": env.clientKey, "Content-Type": "multipart/form-data; boundary=" + boundary,
	})
	if resp.status != 413 {
		t.Fatalf("multipart text field must count toward limit: %d %s", resp.status, resp.body)
	}
	env.app.Settings.Update(context.Background(), map[string]any{"upload.maxBytes": float64(10 * 1024 * 1024)})
	travUpload := strings.Join([]string{
		"--" + boundary,
		`Content-Disposition: form-data; name="file"; filename="../../evil.txt"`,
		"Content-Type: text/plain", "", "data", "--" + boundary + "--", "",
	}, "\r\n")
	resp = env.do("POST", "/gw/inj/files", travUpload, map[string]string{
		"X-Api-Key": env.clientKey, "Content-Type": "multipart/form-data; boundary=" + boundary,
	})
	if resp.status != 200 || strings.Contains(resp.json["body"].(string), "../../evil.txt") {
		t.Fatalf("upload filename traversal must be sanitized: %d %s", resp.status, resp.body)
	}

	// gzip 폭탄: 해제 후 상한 초과 거부
	var gz bytes.Buffer
	gw := gzip.NewWriter(&gz)
	_, _ = gw.Write([]byte(strings.Repeat("A", 500000)))
	_ = gw.Close()
	resp = env.do("POST", "/gw/inj/echo", gz.Bytes(), map[string]string{
		"X-Api-Key": env.clientKey, "Content-Type": "application/json",
		"X-Sunset-Content-Encoding": "gzip",
	})
	if resp.status == 200 {
		t.Fatalf("gzip bomb must be rejected: %d", resp.status)
	}

	// 설정 범위 검증
	for keyName, value := range map[string]any{
		"session.ttlMinutes":                float64(100000000),
		"gateway.defaultRateLimitPerMinute": float64(0),
		"upload.maxBytes":                   float64(-5),
		"upload.allowedExtensions":          []any{},
	} {
		resp := env.do("PUT", "/api/settings", map[string]any{
			"values": map[string]any{keyName: value},
		}, env.admin())
		if resp.status != 400 {
			t.Fatalf("setting %s=%v must be rejected: %d %s", keyName, value, resp.status, resp.body)
		}
	}
}

func TestSecurityCryptoTampering(t *testing.T) {
	env := newSecEnv(t)
	// 암호화 키를 가진 클라이언트 두 개
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 1)
	}
	issueKey := func(appID, apiKey string) string {
		id := env.insertClient(t, appID, apiKey, []string{})
		client, _ := getTyped[ClientDoc](context.Background(), env.app.Store, "clients", id)
		enc, err := encryptAtRestForClient(
			base64.StdEncoding.EncodeToString(keyBytes), env.app.Config.JWTSecret, id)
		if err != nil {
			t.Fatal(err)
		}
		client.EncryptionKeyEncrypted = &enc
		client.EncryptionKeyVersion = intPtr(1)
		client.EncryptionKeyFingerprint = strPtr(keyFingerprint(keyBytes))
		_ = putTyped(context.Background(), env.app.Store, "clients", id, *client)
		env.app.Snapshot.Invalidate()
		env.app.KeyCache.InvalidateClient(id)
		return id
	}
	issueKey("crypto-a", "sg_crypto_a_key_0123456789ab")
	env.insertRoute(t, "crypto", func(r *RouteDoc) { r.EncryptionMode = strPtr("required") })
	env.insertRoute(t, "crypto2", func(r *RouteDoc) { r.EncryptionMode = strPtr("required") })
	headers := map[string]string{
		"X-Api-Key":    "sg_crypto_a_key_0123456789ab",
		"Content-Type": v2ContentType, "X-Sunset-Encrypted": "v2",
	}
	frame, err := encryptV2Frame([]byte(`{"secret":"hello"}`), keyBytes, v2Aad("crypto", "crypto-a"))
	if err != nil {
		t.Fatal(err)
	}
	if resp := env.do("POST", "/gw/crypto/echo", frame, headers); resp.status != 200 {
		t.Fatalf("valid v2 frame: %d %s", resp.status, resp.body)
	}
	// 비트 플립: nonce/암호문/태그
	for _, pos := range []int{1, 13, len(frame) - 1} {
		tampered := append([]byte{}, frame...)
		tampered[pos] ^= 0x01
		resp := env.do("POST", "/gw/crypto/echo", tampered, headers)
		if resp.status != 400 || strings.Contains(string(resp.body), "hello") {
			t.Fatalf("v2 bit flip at %d: %d %s", pos, resp.status, resp.body)
		}
	}
	// AAD 바인딩: 다른 라우트로 재전송
	if resp := env.do("POST", "/gw/crypto2/echo", frame, headers); resp.status != 400 {
		t.Fatalf("v2 cross-route replay: %d %s", resp.status, resp.body)
	}
	// 응답 프레임을 요청으로 재전송
	respFrame, _ := encryptV2Frame([]byte(`{"secret":"hello"}`), keyBytes, v2ResponseAad("crypto", "crypto-a"))
	if resp := env.do("POST", "/gw/crypto/echo", respFrame, headers); resp.status != 400 {
		t.Fatalf("v2 response-as-request replay: %d", resp.status)
	}
	// 필드 암호화 변조
	env.insertRoute(t, "fieldroute", nil)
	fieldFrame, _ := encryptV2Frame([]byte(`"topsecret"`), keyBytes, v2Aad("fieldroute", "crypto-a"))
	fieldB64 := base64.RawURLEncoding.EncodeToString(fieldFrame)
	fieldBody := fmt.Sprintf(`{"name":{"$enc":%q}}`, fieldB64)
	fieldHeaders := map[string]string{
		"X-Api-Key": "sg_crypto_a_key_0123456789ab", "Content-Type": "application/json",
		"X-Sunset-Encrypted-Fields": "name",
	}
	if resp := env.do("POST", "/gw/fieldroute/echo", fieldBody, fieldHeaders); resp.status != 200 ||
		!strings.Contains(string(resp.body), "topsecret") {
		t.Fatalf("field decrypt: %d %s", resp.status, resp.body)
	}
	tamperedField := append([]byte{}, fieldFrame...)
	tamperedField[len(tamperedField)-1] ^= 0x01
	badBody := fmt.Sprintf(`{"name":{"$enc":%q}}`, base64.RawURLEncoding.EncodeToString(tamperedField))
	if resp := env.do("POST", "/gw/fieldroute/echo", badBody, fieldHeaders); resp.status != 400 ||
		strings.Contains(string(resp.body), "topsecret") {
		t.Fatalf("field tamper: %d %s", resp.status, resp.body)
	}
	// __proto__ 필드 경로
	protoHeaders := map[string]string{
		"X-Api-Key": "sg_crypto_a_key_0123456789ab", "Content-Type": "application/json",
		"X-Sunset-Encrypted-Fields": "__proto__.polluted",
	}
	protoBody := fmt.Sprintf(`{"__proto__":{"polluted":{"$enc":%q}}}`, fieldB64)
	if resp := env.do("POST", "/gw/fieldroute/echo", protoBody, protoHeaders); resp.status != 400 {
		t.Fatalf("__proto__ field path: %d %s", resp.status, resp.body)
	}

	// at-rest 키 바꿔치기: 다른 클라이언트의 암호화 키를 복사하면 지문 불일치로 거부
	otherID := issueKey("crypto-b", "sg_crypto_b_key_0123456789ab")
	clients, _ := listTyped[ClientDoc](context.Background(), env.app.Store, "clients")
	var aClient, bClient *ClientDoc
	for i := range clients {
		if clients[i].AppID == "crypto-a" {
			aClient = &clients[i]
		}
		if clients[i].ID == otherID {
			bClient = &clients[i]
		}
	}
	// B의 키를 다른 값으로 교체한 뒤 A에 복사
	otherKey := make([]byte, 32)
	for i := range otherKey {
		otherKey[i] = byte(200 - i)
	}
	encOther, _ := encryptAtRestForClient(
		base64.StdEncoding.EncodeToString(otherKey), env.app.Config.JWTSecret, otherID)
	bClient.EncryptionKeyEncrypted = &encOther
	bClient.EncryptionKeyFingerprint = strPtr(keyFingerprint(otherKey))
	_ = putTyped(context.Background(), env.app.Store, "clients", bClient.ID, *bClient)
	aClient.EncryptionKeyEncrypted = &encOther
	_ = putTyped(context.Background(), env.app.Store, "clients", aClient.ID, *aClient)
	env.app.Snapshot.Invalidate()
	env.app.KeyCache.InvalidateClient(aClient.ID)
	if resp := env.do("POST", "/gw/crypto/echo", frame, headers); resp.status != 400 {
		t.Fatalf("swapped at-rest key must be rejected: %d %s", resp.status, resp.body)
	}
}

func TestSecurityRateLimitCORSMetricsCache(t *testing.T) {
	env := newSecEnv(t)
	env.insertRoute(t, "cachedsec", func(r *RouteDoc) {
		r.AuthRequired = false
		r.CacheTTLSeconds = intPtr(60)
	})
	// 캐시 오염: Authorization이 다르면 다른 응답을 받아야 함
	first := env.do("GET", "/gw/cachedsec/count", nil, map[string]string{"Authorization": "Bearer user-a"})
	second := env.do("GET", "/gw/cachedsec/count", nil, map[string]string{"Authorization": "Bearer user-b"})
	if first.json["auth"] != "Bearer user-a" || second.json["auth"] != "Bearer user-b" {
		t.Fatalf("cache must not leak across Authorization: %s / %s", first.body, second.body)
	}
	if second.headers.Get("X-Sunset-Cache") == "hit" {
		t.Fatalf("authorized response must not be served from shared cache")
	}

	// CORS: 임의 오리진 반사 금지, null 오리진 credentials 금지, 프리플라이트 헤더 필터
	evil := env.do("GET", "/health", nil, map[string]string{"Origin": "https://evil.example"})
	if evil.headers.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("cors evil origin reflected: %v", evil.headers)
	}
	nullOrigin := env.do("GET", "/health", nil, map[string]string{"Origin": "null"})
	if nullOrigin.headers.Get("Access-Control-Allow-Credentials") == "true" {
		t.Fatalf("cors null origin must not allow credentials")
	}
	preflight := env.do("OPTIONS", "/api/routes", nil, map[string]string{
		"Origin": "https://console.example", "Access-Control-Request-Method": "POST",
		"Access-Control-Request-Headers": "authorization, x-evil-header",
	})
	if strings.Contains(preflight.headers.Get("Access-Control-Allow-Headers"), "x-evil-header") {
		t.Fatalf("preflight must not reflect arbitrary headers: %v", preflight.headers)
	}

	// XFF 위조로 메트릭 루프백 우회 (TRUST_PROXY=true여도 실제 접속 주소 기준)
	env.app.Config.TrustProxy = true
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.RemoteAddr = "203.0.113.9:5555"
	req.Header.Set("X-Forwarded-For", "127.0.0.1")
	rec := httptest.NewRecorder()
	env.app.handler().ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatalf("metrics XFF spoof: %d", rec.Code)
	}
	env.app.Config.TrustProxy = false

	// TRUST_PROXY 홉 수: 프록시가 덧붙인 마지막 항목이 실제 클라이언트
	hopsCfg := Config{TrustProxyHops: 1}
	hopReq := httptest.NewRequest("GET", "/", nil)
	hopReq.RemoteAddr = "10.0.0.1:1234"
	hopReq.Header.Set("X-Forwarded-For", "127.0.0.1, 203.0.113.7")
	if got := clientIP(hopsCfg, hopReq); got != "203.0.113.7" {
		t.Fatalf("trust proxy hops must ignore spoofed prefix: %s", got)
	}

	// 속도 제한 경계 우회 완화: 이전 윈도우 카운터 반영
	kv := env.app.Kv
	prevWindow := time.Now().UnixMilli()/60000 - 1
	_ = kv.Set(context.Background(), fmt.Sprintf("rl:route:boundary:%d", prevWindow), "100", 120)
	if err := env.app.checkRateLimit(context.Background(), "route:boundary", 10); err == nil {
		t.Fatalf("rate limit must account previous window burst")
	}

	// WebSocket도 속도 제한 적용
	env.insertRoute(t, "wslimited", func(r *RouteDoc) {
		r.AuthRequired = false
		r.RateLimitPerMinute = 1
	})
	address := strings.TrimPrefix(env.server.URL, "http://")
	dialWS := func() string {
		conn, err := net.DialTimeout("tcp", address, 3*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		key := base64.StdEncoding.EncodeToString(make([]byte, 16))
		_, _ = fmt.Fprintf(conn,
			"GET /gw/wslimited/echo HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
			address, key)
		buf := make([]byte, 4096)
		n, _ := conn.Read(buf)
		return string(buf[:n])
	}
	_ = dialWS()
	secondWS := dialWS()
	if !strings.Contains(secondWS, "429") {
		t.Fatalf("websocket rate limit: %q", secondWS)
	}
}

func TestSecurityConfigDefaults(t *testing.T) {
	t.Setenv("SEED_DEMO", "")
	t.Setenv("JWT_SECRET", "")
	cfg := loadConfig()
	if cfg.SeedDemo {
		t.Fatalf("SEED_DEMO must default to false")
	}
	if err := validateRuntimeConfig(cfg); err == nil {
		t.Fatalf("missing/default JWT secret must fail startup")
	}
	cfg.JWTSecret = "short"
	if err := validateRuntimeConfig(cfg); err == nil {
		t.Fatalf("short JWT secret must fail startup")
	}
	cfg.JWTSecret = "change-me-at-least-32-random-characters"
	if err := validateRuntimeConfig(cfg); err == nil {
		t.Fatalf("placeholder JWT secret must fail startup")
	}
	cfg.JWTSecret = "a-very-long-random-secret-value-0123456789"
	if err := validateRuntimeConfig(cfg); err != nil {
		t.Fatalf("strong JWT secret must pass: %v", err)
	}
}

func TestSecuritySecondPass(t *testing.T) {
	env := newSecEnv(t)
	// 라우트 커스텀 헤더 값은 routes:manage 없는 조회자에게 마스킹
	env.insertRoute(t, "secret-header", func(r *RouteDoc) {
		r.Headers = map[string]string{"x-upstream-token": "super-secret-value"}
	})
	_, viewerTok := env.insertUser(t, "viewer2", []string{"VIEWER"}, false)
	list := env.do("GET", "/api/routes?q=secret-header", nil,
		map[string]string{"Authorization": "Bearer " + viewerTok})
	if strings.Contains(string(list.body), "super-secret-value") {
		t.Fatalf("route header secret leaked to viewer: %s", list.body)
	}
	adminList := env.do("GET", "/api/routes?q=secret-header", nil, env.admin())
	if !strings.Contains(string(adminList.body), "super-secret-value") {
		t.Fatalf("route manager must see header value: %s", adminList.body)
	}

	// TRACE·빈 메서드 레거시 라우트 거부
	env.insertRoute(t, "legacy-methods", func(r *RouteDoc) { r.Methods = nil })
	key := map[string]string{"X-Api-Key": env.clientKey}
	if resp := env.do("TRACE", "/gw/legacy-methods/echo", nil, key); resp.status != 405 {
		t.Fatalf("legacy empty methods must reject: %d", resp.status)
	}
	if resp := env.do("GET", "/gw/legacy-methods/echo", nil, key); resp.status != 405 {
		t.Fatalf("legacy empty methods must reject GET too: %d", resp.status)
	}

	// 다운로드 파일명 탈출 위생
	if got := sanitizeContentDisposition(`attachment; filename="../../evil.txt"`); strings.Contains(got, "../") {
		t.Fatalf("content disposition traversal: %s", got)
	}

	// 72바이트 초과 비밀번호 거부 (bcrypt 절단 동등성 방지)
	longPassword := strings.Repeat("a", 73)
	resp := env.do("POST", "/api/users", map[string]any{
		"username": "longpw", "displayName": "x", "password": longPassword,
		"roles": []string{"VIEWER"},
	}, env.admin())
	if resp.status != 400 {
		t.Fatalf("over-72-byte password: %d %s", resp.status, resp.body)
	}

	// 쿠키 속성: SameSite=Strict, https에서는 Secure
	env.app.Config.TrustProxy = true
	login := env.do("POST", "/api/auth/login", map[string]string{
		"username": "admin", "password": "password-1234",
	}, map[string]string{"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.5"})
	env.app.Config.TrustProxy = false
	cookie := login.headers.Get("Set-Cookie")
	if !strings.Contains(cookie, "SameSite=Strict") || !strings.Contains(cookie, "Secure") ||
		!strings.Contains(cookie, "HttpOnly") {
		t.Fatalf("cookie attributes: %s", cookie)
	}

	// /ready 외부 노출 최소화
	req := httptest.NewRequest("GET", "/ready", nil)
	req.RemoteAddr = "203.0.113.9:5555"
	rec := httptest.NewRecorder()
	env.app.handler().ServeHTTP(rec, req)
	if strings.Contains(rec.Body.String(), "dependencies") ||
		strings.Contains(rec.Body.String(), "JWT_SECRET") {
		t.Fatalf("ready detail leaked externally: %s", rec.Body.String())
	}
}

func TestSecurityThirdPass(t *testing.T) {
	env := newSecEnv(t)
	env.insertRoute(t, "cookiecheck", nil)
	key := map[string]string{"X-Api-Key": env.clientKey}

	// 관리자 세션 쿠키는 업스트림으로 넘어가지 않고 다른 쿠키는 유지됩니다.
	resp := env.do("GET", "/gw/cookiecheck/echo", nil, map[string]string{
		"X-Api-Key": env.clientKey,
		"Cookie":    "sunset_token=" + env.adminTok + "; app_session=keep-me",
	})
	if resp.status != 200 {
		t.Fatalf("cookie proxy: %d %s", resp.status, resp.body)
	}
	upstreamCookie := env.lastHead.Load().(http.Header).Get("Cookie")
	if strings.Contains(upstreamCookie, "sunset_token") ||
		strings.Contains(upstreamCookie, env.adminTok) {
		t.Fatalf("gateway cookie leaked upstream: %s", upstreamCookie)
	}
	if !strings.Contains(upstreamCookie, "app_session=keep-me") {
		t.Fatalf("client cookie must be preserved: %s", upstreamCookie)
	}
	_ = key

	// 외부 AI 주소: 접두사 위장 호스트·메타데이터·자격 증명 포함 거부
	for _, raw := range []string{
		"http://localhost.evil.example/v1",
		"http://127.0.0.1.evil.example/v1",
		"http://localhost@evil.example/v1",
		"https://169.254.169.254/v1",
		"https://metadata.google.internal/v1",
		"https://user:pass@api.example.com/v1",
		"http://192.168.0.10:11434/v1",
	} {
		if _, err := validateAIBaseURL(raw); err == nil {
			t.Fatalf("AI base URL must be rejected: %s", raw)
		}
	}
	for _, raw := range []string{
		"https://api.example.com/v1", "http://localhost:11434/v1",
		"http://127.0.0.1:11434/v1", "http://[::1]:11434/v1",
	} {
		if _, err := validateAIBaseURL(raw); err != nil {
			t.Fatalf("AI base URL must be accepted: %s (%v)", raw, err)
		}
	}

	// 사설 허용은 요청 컨텍스트 단위: 허용 컨텍스트가 있어도
	// 표시 없는/차단 컨텍스트의 다이얼은 루프백에 닿지 못합니다.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	addr := listener.Addr().String()
	if conn, err := env.app.dialUpstream(context.Background(), "tcp", addr); err == nil {
		conn.Close()
		t.Fatalf("dial without allow-private context must be fail-closed")
	}
	blockedCtx := withAllowPrivateUpstream(context.Background(), false)
	if conn, err := env.app.dialUpstream(blockedCtx, "tcp", addr); err == nil {
		conn.Close()
		t.Fatalf("dial with allowPrivate=false must block loopback")
	}
	allowedCtx := withAllowPrivateUpstream(context.Background(), true)
	conn, err := env.app.dialUpstream(allowedCtx, "tcp", addr)
	if err != nil {
		t.Fatalf("dial with allowPrivate=true must reach loopback: %v", err)
	}
	conn.Close()
	// 메타데이터는 허용 컨텍스트에서도 차단
	if conn, err := env.app.dialUpstream(allowedCtx, "tcp", "169.254.169.254:80"); err == nil {
		conn.Close()
		t.Fatalf("metadata dial must always be blocked")
	}

	// 메모리 KV: 만료·삭제 키가 축출 순서 목록에 무한히 쌓이지 않습니다.
	kv := NewMemoryKv()
	for i := 0; i < memoryKvMaxEntries*2+100; i++ {
		k := fmt.Sprintf("churn:%d", i)
		_ = kv.Set(context.Background(), k, "v", 60)
		_ = kv.Delete(context.Background(), k)
	}
	kv.mu.Lock()
	orderLen := len(kv.order)
	kv.mu.Unlock()
	if orderLen > memoryKvMaxEntries*2+1 {
		t.Fatalf("memory kv order list grows unbounded: %d", orderLen)
	}
}
