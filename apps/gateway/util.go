package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// nowIso는 JavaScript Date.toISOString()과 같은 밀리초 UTC 형식입니다.
func nowIso() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func isoOf(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

var requestIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

func resolveRequestID(headerValue string) string {
	if requestIDRe.MatchString(headerValue) {
		return headerValue
	}
	return newID()
}

// --- 저장용 암호화 (클라이언트 암호화 키를 서버 비밀값 파생 키로 보호) ---

func derivedKey(secret string) []byte {
	sum := sha256.Sum256([]byte("sunset-gateway:" + secret))
	return sum[:]
}

func aesGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func encryptAtRest(plaintextB64, secret string) (string, error) {
	gcm, err := aesGCM(derivedKey(secret))
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, iv, []byte(plaintextB64), nil)
	data, tag := sealed[:len(sealed)-16], sealed[len(sealed)-16:]
	payload, err := marshalNoEscape(map[string]string{
		"iv":   base64.StdEncoding.EncodeToString(iv),
		"tag":  base64.StdEncoding.EncodeToString(tag),
		"data": base64.StdEncoding.EncodeToString(data),
	})
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(payload), nil
}

func decryptAtRest(stored, secret string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(stored)
	if err != nil {
		return "", err
	}
	var parsed struct {
		IV   string `json:"iv"`
		Tag  string `json:"tag"`
		Data string `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", err
	}
	iv, err := base64.StdEncoding.DecodeString(parsed.IV)
	if err != nil {
		return "", err
	}
	tag, err := base64.StdEncoding.DecodeString(parsed.Tag)
	if err != nil {
		return "", err
	}
	data, err := base64.StdEncoding.DecodeString(parsed.Data)
	if err != nil {
		return "", err
	}
	gcm, err := aesGCM(derivedKey(secret))
	if err != nil {
		return "", err
	}
	plain, err := gcm.Open(nil, iv, append(data, tag...), nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// --- v1 본문 암호화 봉투 ---

type bodyEnvelope struct {
	IV   string `json:"iv"`
	Tag  string `json:"tag"`
	Data string `json:"data"`
}

func decryptBody(env bodyEnvelope, key []byte) ([]byte, error) {
	if len(key) != 32 {
		return nil, errors.New("암호화 키 길이가 올바르지 않습니다.")
	}
	iv, err := base64.StdEncoding.DecodeString(env.IV)
	if err != nil {
		return nil, err
	}
	tag, err := base64.StdEncoding.DecodeString(env.Tag)
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(env.Data)
	if err != nil {
		return nil, err
	}
	gcm, err := aesGCM(key)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, iv, append(data, tag...), nil)
}

func encryptBody(plaintext, key []byte) (bodyEnvelope, error) {
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return bodyEnvelope{}, err
	}
	gcm, err := aesGCM(key)
	if err != nil {
		return bodyEnvelope{}, err
	}
	sealed := gcm.Seal(nil, iv, plaintext, nil)
	return bodyEnvelope{
		IV:   base64.StdEncoding.EncodeToString(iv),
		Tag:  base64.StdEncoding.EncodeToString(sealed[len(sealed)-16:]),
		Data: base64.StdEncoding.EncodeToString(sealed[:len(sealed)-16]),
	}, nil
}

// --- 목록 조회 공통 (검색·정렬·페이징) ---

type pageQuery struct {
	Q        string
	Page     int
	PageSize int
	Sort     string
	Order    string
}

func parsePageQuery(values url.Values, defaultSort string) pageQuery {
	page, _ := strconv.Atoi(values.Get("page"))
	if page < 1 {
		page = 1
	}
	pageSize, _ := strconv.Atoi(values.Get("pageSize"))
	if pageSize < 1 {
		pageSize = 20
	}
	if pageSize > 100 {
		pageSize = 100
	}
	sortField := values.Get("sort")
	if sortField == "" {
		sortField = defaultSort
	}
	order := "desc"
	if values.Get("order") == "asc" {
		order = "asc"
	}
	return pageQuery{
		Q:    strings.ToLower(strings.TrimSpace(values.Get("q"))),
		Page: page, PageSize: pageSize, Sort: sortField, Order: order,
	}
}

// paginate는 Node판 paginate와 같은 검색·정렬·페이징을 map 항목에 적용합니다.
func paginate(items []map[string]any, query pageQuery, searchFields []string) map[string]any {
	filtered := items
	if query.Q != "" {
		filtered = nil
		for _, item := range items {
			for _, field := range searchFields {
				if s, ok := item[field].(string); ok && strings.Contains(strings.ToLower(s), query.Q) {
					filtered = append(filtered, item)
					break
				}
			}
		}
	}
	sorted := make([]map[string]any, len(filtered))
	copy(sorted, filtered)
	sort.SliceStable(sorted, func(i, j int) bool {
		av, bv := sorted[i][query.Sort], sorted[j][query.Sort]
		cmp := 0
		af, aok := toFloat(av)
		bf, bok := toFloat(bv)
		if aok && bok {
			switch {
			case af < bf:
				cmp = -1
			case af > bf:
				cmp = 1
			}
		} else {
			cmp = strings.Compare(stringify(av), stringify(bv))
		}
		if query.Order == "asc" {
			return cmp < 0
		}
		return cmp > 0
	})
	total := len(sorted)
	start := (query.Page - 1) * query.PageSize
	if start > total {
		start = total
	}
	end := start + query.PageSize
	if end > total {
		end = total
	}
	pageItems := sorted[start:end]
	if pageItems == nil {
		pageItems = []map[string]any{}
	}
	return map[string]any{
		"items": pageItems, "total": total, "page": query.Page, "pageSize": query.PageSize,
	}
}

func toFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	}
	return 0, false
}

func stringify(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

// raw 문서를 map으로 바꿉니다(숫자는 json.Number로 보존).
func rawToMap(raw json.RawMessage) map[string]any {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return map[string]any{}
	}
	return m
}

func toMap(v any) map[string]any {
	raw, err := marshalNoEscape(v)
	if err != nil {
		return map[string]any{}
	}
	return rawToMap(raw)
}

// --- SSRF 검사 ---

func isPrivateHost(hostname string) bool {
	host := strings.ToLower(hostname)
	if host == "localhost" || strings.HasSuffix(host, ".local") || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	a, b := ip4[0], ip4[1]
	return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) ||
		(a == 192 && b == 168) || (a == 169 && b == 254)
}

func validateUpstreamURL(raw string, allowPrivate bool) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, errors.New("업스트림 URL 형식이 올바르지 않습니다.")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("업스트림 URL은 http 또는 https만 허용합니다.")
	}
	if u.User != nil {
		return nil, errors.New("업스트림 URL에 자격 증명을 포함할 수 없습니다.")
	}
	if !allowPrivate && isPrivateHost(u.Hostname()) {
		return nil, errors.New("사설/루프백 업스트림은 설정에서 차단되어 있습니다.")
	}
	return u, nil
}

func isPrivateIP(ipStr string) bool {
	host := strings.ToLower(strings.Trim(ipStr, "[]"))
	if host == "::1" || host == "::" {
		return true
	}
	if strings.HasPrefix(host, "fe80:") || strings.HasPrefix(host, "fc") || strings.HasPrefix(host, "fd") {
		// Node판과 같은 접두사 검사입니다(호스트명 오탐 방지를 위해 IP일 때만 아래에서 재확인).
		if net.ParseIP(host) != nil {
			return true
		}
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	a, b := ip4[0], ip4[1]
	return a == 10 || a == 127 || a == 0 ||
		(a == 172 && b >= 16 && b <= 31) ||
		(a == 192 && b == 168) ||
		(a == 169 && b == 254) ||
		(a == 100 && b >= 64 && b <= 127)
}

type dnsCacheEntry struct {
	addresses []string
	expiresAt time.Time
}

var (
	dnsCacheMu sync.Mutex
	dnsCache   = map[string]dnsCacheEntry{}
)

// validateUpstreamURLResolved: allowPrivate=false일 때 DNS 해석 결과의 사설 IP까지 검사합니다.
// 검사와 연결 사이의 DNS rebinding(TOCTOU)까지는 막지 못합니다(Node판과 동일).
func validateUpstreamURLResolved(ctx context.Context, raw string, allowPrivate bool) (*url.URL, error) {
	u, err := validateUpstreamURL(raw, allowPrivate)
	if err != nil || allowPrivate {
		return u, err
	}
	hostname := strings.Trim(u.Hostname(), "[]")
	if isPrivateIP(hostname) {
		return nil, errors.New("사설/루프백 업스트림은 설정에서 차단되어 있습니다.")
	}
	if net.ParseIP(hostname) != nil {
		return u, nil
	}
	dnsCacheMu.Lock()
	cached, ok := dnsCache[hostname]
	dnsCacheMu.Unlock()
	var addresses []string
	if ok && cached.expiresAt.After(time.Now()) {
		addresses = cached.addresses
	} else {
		lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ips, lookupErr := net.DefaultResolver.LookupIPAddr(lookupCtx, hostname)
		cancel()
		if lookupErr == nil {
			for _, ip := range ips {
				addresses = append(addresses, ip.IP.String())
			}
		}
		dnsCacheMu.Lock()
		if len(dnsCache) > 1000 {
			dnsCache = map[string]dnsCacheEntry{}
		}
		dnsCache[hostname] = dnsCacheEntry{addresses: addresses, expiresAt: time.Now().Add(60 * time.Second)}
		dnsCacheMu.Unlock()
	}
	for _, address := range addresses {
		if isPrivateIP(address) {
			return nil, errors.New("사설/루프백으로 해석되는 업스트림은 설정에서 차단되어 있습니다.")
		}
	}
	return u, nil
}

// --- 커스텀 헤더 금지 목록 ---

var forbiddenCustomHeaders = map[string]bool{
	"host": true, "connection": true, "content-length": true, "transfer-encoding": true,
	"keep-alive": true, "proxy-authenticate": true, "proxy-authorization": true,
	"te": true, "trailer": true, "upgrade": true,
	"authorization": true, "cookie": true, "x-api-key": true, "x-session-token": true,
	"x-forwarded-for": true, "x-forwarded-proto": true, "x-forwarded-host": true, "x-real-ip": true,
}

func forbiddenCustomHeader(headers map[string]string) string {
	// 결정적 결과를 위해 정렬해 검사합니다(Node판은 삽입 순서).
	names := make([]string, 0, len(headers))
	for name := range headers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		lower := strings.ToLower(name)
		if forbiddenCustomHeaders[lower] || strings.HasPrefix(lower, "x-sunset-") {
			return lower
		}
	}
	return ""
}

// --- W3C traceparent ---

type traceContext struct {
	TraceID      string
	SpanID       string
	ParentSpanID string
	Sampled      bool
}

var traceparentRe = regexp.MustCompile(`^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$`)

func randomHex(bytesLen int) string {
	b := make([]byte, bytesLen)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func resolveTraceContext(headerValue string) traceContext {
	raw := strings.ToLower(strings.TrimSpace(headerValue))
	if m := traceparentRe.FindStringSubmatch(raw); m != nil &&
		m[2] != strings.Repeat("0", 32) && m[3] != strings.Repeat("0", 16) {
		flags, _ := strconv.ParseInt(m[4], 16, 32)
		return traceContext{
			TraceID: m[2], SpanID: randomHex(8), ParentSpanID: m[3], Sampled: flags&1 == 1,
		}
	}
	return traceContext{TraceID: randomHex(16), SpanID: randomHex(8), Sampled: true}
}

func formatTraceparent(trace traceContext) string {
	flags := "00"
	if trace.Sampled {
		flags = "01"
	}
	return "00-" + trace.TraceID + "-" + trace.SpanID + "-" + flags
}

// 클라이언트 IP·프로토콜(TRUST_PROXY 반영).
func clientIP(cfg Config, r *http.Request) string {
	remote := remoteIP(r)
	if cfg.TrustProxy || cfg.TrustProxyHops > 0 {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := splitAndTrim(xff)
			if len(parts) > 0 {
				return parts[0]
			}
		}
		return remote
	}
	if len(cfg.TrustProxyList) > 0 && ipInList(remote, cfg.TrustProxyList) {
		parts := splitAndTrim(r.Header.Get("X-Forwarded-For"))
		// 오른쪽부터 신뢰 프록시를 건너뛰고 처음 만나는 비신뢰 주소를 씁니다.
		for i := len(parts) - 1; i >= 0; i-- {
			if !ipInList(parts[i], cfg.TrustProxyList) {
				return parts[i]
			}
		}
		if len(parts) > 0 {
			return parts[0]
		}
	}
	return remote
}

func requestProtocol(cfg Config, r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	trusted := cfg.TrustProxy || cfg.TrustProxyHops > 0 ||
		(len(cfg.TrustProxyList) > 0 && ipInList(remoteIP(r), cfg.TrustProxyList))
	if trusted {
		if proto := splitAndTrim(r.Header.Get("X-Forwarded-Proto")); len(proto) > 0 && proto[0] != "" {
			return proto[0]
		}
	}
	return "http"
}

func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func splitAndTrim(s string) []string {
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func ipInList(ip string, list []string) bool {
	parsed := net.ParseIP(ip)
	for _, entry := range list {
		if entry == ip {
			return true
		}
		if parsed != nil {
			if _, network, err := net.ParseCIDR(entry); err == nil && network.Contains(parsed) {
				return true
			}
		}
	}
	return false
}

func headerPtr(r *http.Request, name string) *string {
	values := r.Header.Values(name)
	if len(values) == 0 {
		return nil
	}
	return &values[0]
}
