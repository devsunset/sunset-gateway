// WebSocket upgrade 중계(/gw/:slug/*, API 키 인증, 업스트림 터널).
// 표준 라이브러리 Hijacker로 연결을 가로채 업스트림과 양방향 복사합니다.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
)

func isWebSocketUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") &&
		strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

var wsPathRe = regexp.MustCompile(`^/gw/([a-z0-9][a-z0-9-_]*)/?(.*)$`)

func (a *App) handleWebSocketUpgrade(w http.ResponseWriter, r *http.Request, rc *requestContext) {
	startedAt := time.Now()
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		writeJSON(w, 500, map[string]any{
			"error": map[string]any{"code": "INTERNAL_ERROR", "message": "서버 내부 오류가 발생했습니다."},
		})
		return
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	reject := func(status int, code, message string) {
		body, _ := marshalNoEscape(map[string]any{
			"error": map[string]any{"code": code, "message": message},
		})
		_, _ = fmt.Fprintf(conn,
			"HTTP/1.1 %d %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			status, http.StatusText(status), len(body), body)
		conn.Close()
	}

	match := wsPathRe.FindStringSubmatch(r.URL.Path)
	if match == nil {
		reject(404, "NOT_FOUND", "요청한 경로를 찾을 수 없습니다.")
		return
	}
	slug := match[1]
	rest := ""
	if match[2] != "" {
		rest = "/" + match[2]
	}
	// 업스트림 요청 라인에는 이스케이프된 경로만 넣어 CRLF·공백 주입을 막습니다.
	escapedTrimmed := strings.TrimPrefix(r.URL.EscapedPath(), "/gw/")
	escapedRest := ""
	if index := strings.Index(escapedTrimmed, "/"); index >= 0 {
		escapedRest = escapedTrimmed[index:]
	}
	if !validateEscapedPath(escapedRest) {
		reject(400, "PATH_INVALID", "요청 경로가 올바르지 않습니다.")
		return
	}
	trace := resolveTraceContext(r.Header.Get("Traceparent"))
	ctx := r.Context()
	snapshot, err := a.Snapshot.Get(ctx)
	if err != nil {
		reject(500, "GATEWAY_ERROR", "게이트웨이 내부 오류가 발생했습니다.")
		return
	}
	var route *RouteDoc
	for i := range snapshot.Routes {
		if snapshot.Routes[i].Slug == slug {
			route = &snapshot.Routes[i]
			break
		}
	}
	if route == nil {
		reject(404, "ROUTE_NOT_FOUND", "라우트를 찾을 수 없습니다.")
		return
	}
	if !route.Enabled {
		reject(503, "ROUTE_DISABLED", "라우트가 비활성화되어 있습니다.")
		return
	}
	if normalizeEncryptionMode(route) == "required" {
		reject(400, "ENCRYPTION_REQUIRED", "암호화 필수 라우트는 WebSocket을 지원하지 않습니다.")
		return
	}
	if len(route.Methods) > 0 && !contains(route.Methods, http.MethodGet) {
		reject(405, "METHOD_NOT_ALLOWED", "허용되지 않은 메서드입니다.")
		return
	}

	apiKey := extractAPIKey(r)
	if apiKey == "" {
		apiKey = r.URL.Query().Get("api_key")
	}
	var client *ClientDoc
	if apiKey != "" {
		client = a.findClientByAPIKey(ctx, strings.TrimSpace(apiKey), snapshot.Clients)
	}
	if route.AuthRequired {
		if apiKey == "" {
			reject(401, "API_KEY_REQUIRED", "API 키가 필요합니다.")
			return
		}
		if client == nil || !client.Enabled {
			reject(401, "API_KEY_INVALID", "API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다.")
			return
		}
		if len(client.AllowedRouteSlugs) > 0 && !contains(client.AllowedRouteSlugs, slug) {
			reject(403, "ROUTE_NOT_ALLOWED", "이 클라이언트는 해당 라우트를 사용할 수 없습니다.")
			return
		}
	}
	if route.SessionRequired {
		sessionToken := r.Header.Get("X-Session-Token")
		if sessionToken == "" {
			sessionToken = r.URL.Query().Get("session_token")
		}
		if sessionToken == "" {
			reject(401, "SESSION_REQUIRED", "세션 토큰이 필요합니다.")
			return
		}
		stored, ok, err := a.Kv.Get(ctx, "session:"+sessionToken)
		if err != nil || !ok {
			reject(401, "SESSION_INVALID", "세션이 만료되었거나 올바르지 않습니다.")
			return
		}
		var session struct {
			ClientID string `json:"clientId"`
		}
		if err := json.Unmarshal([]byte(stored), &session); err != nil ||
			client == nil || session.ClientID != client.ID {
			reject(401, "SESSION_INVALID", "세션이 클라이언트와 일치하지 않습니다.")
			return
		}
	}

	// WebSocket도 일반 프록시와 같은 속도 제한을 적용합니다.
	defaultLimit := clampSettingNumber(snapshot.Settings,
		"gateway.defaultRateLimitPerMinute", 600, 1, 1000000)
	routeLimit := float64(route.RateLimitPerMinute)
	if routeLimit <= 0 {
		routeLimit = defaultLimit
	}
	if err := a.checkRateLimit(ctx, "route:"+slug, routeLimit); err != nil {
		reject(429, "RATE_LIMITED", "속도 제한을 초과했습니다. 잠시 후 다시 시도하십시오.")
		return
	}
	if client != nil {
		clientLimit := float64(client.RateLimitPerMinute)
		if clientLimit <= 0 {
			clientLimit = defaultLimit
		}
		if err := a.checkRateLimit(ctx, "client:"+client.ID, clientLimit); err != nil {
			reject(429, "RATE_LIMITED", "속도 제한을 초과했습니다. 잠시 후 다시 시도하십시오.")
			return
		}
	}

	allowPrivate := settingBoolean(snapshot.Settings, "gateway.allowPrivateUpstream")
	selection := a.selectUpstream(ctx, route, allowPrivate)
	if selection.candidate == nil {
		reject(503, "NO_HEALTHY_UPSTREAM", "사용 가능한 업스트림이 없습니다.")
		return
	}
	picked := selection.candidate
	threshold := settingNumber(snapshot.Settings, "gateway.circuitBreakerThreshold", 5)
	resetMs := settingNumber(snapshot.Settings, "gateway.circuitBreakerResetMs", 30000)
	if !validateUpstreamPath(route.UpstreamPath) {
		reject(502, "UPSTREAM_INVALID", "업스트림 경로가 올바르지 않습니다.")
		return
	}
	upstreamPath := route.UpstreamPath
	if route.StripPrefix {
		upstreamPath += escapedRest
	} else {
		upstreamPath += "/" + slug + escapedRest
	}
	if upstreamPath == "" {
		upstreamPath = "/"
	}
	if !strings.HasPrefix(upstreamPath, "/") {
		upstreamPath = "/" + upstreamPath
	}
	// 인증용 쿼리 파라미터는 업스트림으로 넘기지 않습니다.
	query := r.URL.Query()
	query.Del("api_key")
	query.Del("session_token")
	targetPath := upstreamPath
	if encoded := query.Encode(); encoded != "" {
		targetPath += "?" + encoded
	}
	isTLS := picked.base.Scheme == "https"
	port := picked.base.Port()
	if port == "" {
		if isTLS {
			port = "443"
		} else {
			port = "80"
		}
	}
	address := net.JoinHostPort(picked.base.Hostname(), port)
	dialCtx, dialCancel := context.WithTimeout(
		withAllowPrivateUpstream(ctx, allowPrivate),
		time.Duration(maxInt(route.TimeoutMs, 1000))*time.Millisecond)
	rawConn, err := a.dialUpstream(dialCtx, "tcp", address)
	dialCancel()
	if err != nil {
		a.recordCircuitFailure(picked.key, threshold, resetMs)
		reject(502, "UPSTREAM_UNREACHABLE", "업스트림에 연결할 수 없습니다.")
		return
	}
	var upstreamConn net.Conn = rawConn
	if isTLS {
		tlsConn := tls.Client(rawConn, &tls.Config{
			ServerName: picked.base.Hostname(), MinVersion: tls.VersionTLS12,
		})
		_ = tlsConn.SetDeadline(time.Now().Add(10 * time.Second))
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			rawConn.Close()
			a.recordCircuitFailure(picked.key, threshold, resetMs)
			reject(502, "UPSTREAM_UNREACHABLE", "업스트림에 연결할 수 없습니다.")
			return
		}
		_ = tlsConn.SetDeadline(time.Time{})
		upstreamConn = tlsConn
	}

	var requestBuilder strings.Builder
	fmt.Fprintf(&requestBuilder, "GET %s HTTP/1.1\r\nHost: %s\r\n", targetPath, picked.base.Host)
	for name, values := range r.Header {
		lower := strings.ToLower(name)
		if lower == "host" || lower == "x-api-key" || lower == "x-session-token" ||
			strings.HasPrefix(lower, "x-sunset-") ||
			strings.HasPrefix(lower, "x-forwarded-") ||
			lower == "forwarded" || lower == "x-real-ip" {
			continue
		}
		if lower == "authorization" && len(values) > 0 && strings.HasPrefix(values[0], "ApiKey ") {
			continue
		}
		if lower == "cookie" {
			values = stripGatewayCookie(values)
		}
		for _, value := range values {
			if strings.ContainsAny(value, "\r\n") {
				continue
			}
			fmt.Fprintf(&requestBuilder, "%s: %s\r\n", name, value)
		}
	}
	for name, value := range route.Headers {
		if validateCustomHeaders(map[string]string{name: value}) == nil {
			fmt.Fprintf(&requestBuilder, "%s: %s\r\n", name, value)
		}
	}
	fmt.Fprintf(&requestBuilder, "x-sunset-route: %s\r\n", slug)
	if client != nil {
		fmt.Fprintf(&requestBuilder, "x-sunset-client-app: %s\r\n", client.AppID)
	}
	fmt.Fprintf(&requestBuilder, "x-forwarded-for: %s\r\n", rc.ClientIP)
	fmt.Fprintf(&requestBuilder, "x-forwarded-proto: %s\r\n", rc.Protocol)
	fmt.Fprintf(&requestBuilder, "traceparent: %s\r\n\r\n", formatTraceparent(trace))
	if _, err := io.WriteString(upstreamConn, requestBuilder.String()); err != nil {
		upstreamConn.Close()
		a.recordCircuitFailure(picked.key, threshold, resetMs)
		reject(502, "UPSTREAM_UNREACHABLE", "업스트림에 연결할 수 없습니다.")
		return
	}
	// 클라이언트가 이미 보낸 바이트(핸드셰이크 뒤 프레임)가 있으면 전달합니다.
	if buffered.Reader.Buffered() > 0 {
		pending, _ := buffered.Reader.Peek(buffered.Reader.Buffered())
		_, _ = upstreamConn.Write(pending)
		_, _ = buffered.Reader.Discard(len(pending))
	}

	a.trackTunnel(conn)
	a.trackTunnel(upstreamConn)
	defer a.untrackTunnel(conn)
	defer a.untrackTunnel(upstreamConn)

	// 업스트림 첫 응답으로 상태 코드를 기록합니다.
	upstreamReader := bufio.NewReader(upstreamConn)
	statusCode := 502
	_ = upstreamConn.SetReadDeadline(time.Now().Add(15 * time.Second))
	statusLine, statusErr := upstreamReader.ReadString('\n')
	_ = upstreamConn.SetReadDeadline(time.Time{})
	if statusErr == nil {
		var parsed int
		if _, scanErr := fmt.Sscanf(statusLine, "HTTP/1.1 %d", &parsed); scanErr != nil {
			_, _ = fmt.Sscanf(statusLine, "HTTP/1.0 %d", &parsed)
		}
		if parsed != 0 {
			statusCode = parsed
		}
		_, _ = io.WriteString(conn, statusLine)
	} else {
		a.recordCircuitFailure(picked.key, threshold, resetMs)
		conn.Close()
		upstreamConn.Close()
		return
	}
	if statusCode == 101 {
		a.recordCircuitSuccess(picked.key)
	} else if statusCode >= 500 {
		a.recordCircuitFailure(picked.key, threshold, resetMs)
	}
	log := baseLog(r, rc, slug, "/gw/"+slug+rest, trace)
	log.RouteID = &route.ID
	if client != nil {
		log.ClientID = &client.ID
		log.ClientAppID = &client.AppID
	}
	log.StatusCode = statusCode
	log.DurationMs = time.Since(startedAt).Milliseconds()
	if isTLS {
		log.Protocol = "wss"
	} else {
		log.Protocol = "ws"
	}
	log.UpstreamURL = &picked.upstream.URL
	a.enqueueRequestLog(log)
	// Node판은 WebSocket 로그에 encryption 메트릭을 세지 않습니다.

	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(conn, upstreamReader)
		conn.Close()
		upstreamConn.Close()
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(upstreamConn, conn)
		upstreamConn.Close()
		conn.Close()
		done <- struct{}{}
	}()
	<-done
}

func (a *App) trackTunnel(conn net.Conn) {
	a.wsMu.Lock()
	a.wsTunnels[conn] = true
	a.wsMu.Unlock()
}

func (a *App) untrackTunnel(conn net.Conn) {
	a.wsMu.Lock()
	delete(a.wsTunnels, conn)
	a.wsMu.Unlock()
}

func (a *App) closeWebSocketTunnels() {
	a.wsMu.Lock()
	defer a.wsMu.Unlock()
	for conn := range a.wsTunnels {
		_ = conn.Close()
	}
	a.wsTunnels = map[netConn]bool{}
}

var (
	_ = context.Background
	_ = json.Marshal
)
