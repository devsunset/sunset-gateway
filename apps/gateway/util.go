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
	"net/netip"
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
	return encryptAtRestInternal(plaintextB64, secret, nil, "")
}

// encryptAtRestForClient는 클라이언트 ID를 AAD로 묶어, DB에서 다른 클라이언트의
// 암호화 키를 복사해 넣어도 복호화되지 않게 합니다(v2 형식).
func encryptAtRestForClient(plaintextB64, secret, clientID string) (string, error) {
	return encryptAtRestInternal(plaintextB64, secret,
		[]byte("sunset-gateway/at-rest|"+clientID), "v2.")
}

func encryptAtRestInternal(plaintextB64, secret string, aad []byte, prefix string) (string, error) {
	gcm, err := aesGCM(derivedKey(secret))
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nil, iv, []byte(plaintextB64), aad)
	data, tag := sealed[:len(sealed)-16], sealed[len(sealed)-16:]
	payload, err := marshalNoEscape(map[string]string{
		"iv":   base64.StdEncoding.EncodeToString(iv),
		"tag":  base64.StdEncoding.EncodeToString(tag),
		"data": base64.StdEncoding.EncodeToString(data),
	})
	if err != nil {
		return "", err
	}
	return prefix + base64.StdEncoding.EncodeToString(payload), nil
}

func decryptAtRest(stored, secret string) (string, error) {
	return decryptAtRestInternal(stored, secret, "")
}

// decryptAtRestForClient는 v2 형식이면 AAD를 검증하고, 구형식은 호환 복호화합니다.
func decryptAtRestForClient(stored, secret, clientID string) (string, error) {
	return decryptAtRestInternal(stored, secret, clientID)
}

func decryptAtRestInternal(stored, secret, clientID string) (string, error) {
	var aad []byte
	if strings.HasPrefix(stored, "v2.") {
		if clientID == "" {
			return "", errors.New("클라이언트 바인딩 키는 클라이언트 ID가 필요합니다")
		}
		aad = []byte("sunset-gateway/at-rest|" + clientID)
		stored = strings.TrimPrefix(stored, "v2.")
	}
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
	plain, err := gcm.Open(nil, iv, append(data, tag...), aad)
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
	if page > 1000000 {
		page = 1000000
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
// 정책: gateway.allowPrivateUpstream=false면 사설·루프백·예약 대역을 모두 막고,
// true여도 클라우드 메타데이터·링크로컬·멀티캐스트·미지정 주소는 항상 막습니다.
// 검증 시점 검사만으로는 DNS rebinding(TOCTOU)을 막을 수 없어, 실제 연결 시점에
// 해석된 IP를 다시 검사하고 그 IP로 직접 연결합니다(dialUpstream).

var alwaysBlockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("169.254.0.0/16"), // 링크로컬 + 클라우드 메타데이터
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("224.0.0.0/4"), // 멀티캐스트
	netip.MustParsePrefix("ff00::/8"),
	netip.MustParsePrefix("0.0.0.0/8"), // "this host" 대역
}

var privatePrefixes = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // CGNAT 공유 주소
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),    // 문서용 TEST-NET-1
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
	netip.MustParsePrefix("198.18.0.0/15"),   // 벤치마크
	netip.MustParsePrefix("240.0.0.0/4"),     // 예약
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("fc00::/7"),      // ULA
	netip.MustParsePrefix("2001:db8::/32"), // 문서용
	netip.MustParsePrefix("100::/64"),      // discard-only
}

var metadataIPs = map[string]bool{
	"169.254.169.254": true, "169.254.170.2": true, // AWS IMDS / ECS
	"100.100.100.200": true, // Alibaba
	"fd00:ec2::254":   true, // AWS IPv6 IMDS
	"192.0.0.192":     true, // Oracle
}

func ipBlocked(addr netip.Addr, allowPrivate bool) bool {
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsUnspecified() || addr.IsMulticast() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() {
		return true
	}
	if metadataIPs[addr.String()] {
		return true
	}
	for _, prefix := range alwaysBlockedPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	if allowPrivate {
		return false
	}
	if addr.IsLoopback() || addr.IsPrivate() {
		return true
	}
	for _, prefix := range privatePrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// parseNumericIP는 2130706433, 0x7f000001, 0177.0.0.1, 127.1 같은
// inet_aton 형태의 숫자 IP 표기를 해석합니다(파서 차이 우회 방지).
func parseNumericIP(host string) (netip.Addr, bool) {
	parts := strings.Split(host, ".")
	if len(parts) > 4 {
		return netip.Addr{}, false
	}
	values := make([]uint64, len(parts))
	for i, part := range parts {
		if part == "" {
			return netip.Addr{}, false
		}
		value, err := strconv.ParseUint(part, 0, 64)
		if err != nil {
			// 08/09처럼 8진수로 읽히지 않는 십진 표기도 시도합니다.
			value, err = strconv.ParseUint(part, 10, 64)
			if err != nil {
				return netip.Addr{}, false
			}
		}
		values[i] = value
	}
	var bytes4 [4]byte
	for i := 0; i < len(values)-1; i++ {
		if values[i] > 255 {
			return netip.Addr{}, false
		}
		bytes4[i] = byte(values[i])
	}
	last := values[len(values)-1]
	remaining := 4 - (len(values) - 1)
	if last >= uint64(1)<<(8*remaining) {
		return netip.Addr{}, false
	}
	for i := remaining - 1; i >= 0; i-- {
		bytes4[len(values)-1+i] = byte(last & 0xff)
		last >>= 8
	}
	return netip.AddrFrom4(bytes4), true
}

func hostIP(hostname string) (netip.Addr, bool) {
	host := strings.Trim(strings.ToLower(hostname), "[]")
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Unmap(), true
	}
	return parseNumericIP(host)
}

func isPrivateHost(hostname string) bool {
	host := strings.TrimSuffix(strings.ToLower(hostname), ".")
	if host == "localhost" || strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") || host == "metadata.google.internal" {
		return true
	}
	if addr, ok := hostIP(host); ok {
		return ipBlocked(addr, false)
	}
	return false
}

func isPrivateIP(ipStr string) bool {
	if addr, ok := hostIP(ipStr); ok {
		return ipBlocked(addr, false)
	}
	return false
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
	if u.Fragment != "" || u.RawQuery != "" || u.ForceQuery {
		return nil, errors.New("업스트림 URL에 쿼리·프래그먼트를 포함할 수 없습니다.")
	}
	if u.Path != "" && u.Path != "/" {
		return nil, errors.New("업스트림 URL 경로는 upstreamPath에 지정하십시오.")
	}
	hostname := u.Hostname()
	if hostname == "" || strings.Contains(hostname, "%") {
		return nil, errors.New("업스트림 URL 형식이 올바르지 않습니다.")
	}
	if port := u.Port(); port != "" {
		portNumber, err := strconv.Atoi(port)
		if err != nil || portNumber < 1 || portNumber > 65535 {
			return nil, errors.New("업스트림 URL 포트가 올바르지 않습니다.")
		}
	}
	host := strings.TrimSuffix(strings.ToLower(hostname), ".")
	if host == "metadata.google.internal" {
		return nil, errors.New("메타데이터 업스트림은 허용하지 않습니다.")
	}
	if addr, ok := hostIP(hostname); ok && ipBlocked(addr, allowPrivate) {
		return nil, errors.New("차단된 업스트림 주소입니다.")
	}
	if !allowPrivate && isPrivateHost(hostname) {
		return nil, errors.New("사설/루프백 업스트림은 설정에서 차단되어 있습니다.")
	}
	return u, nil
}

type dnsCacheEntry struct {
	addresses []string
	expiresAt time.Time
}

var (
	dnsCacheMu sync.Mutex
	dnsCache   = map[string]dnsCacheEntry{}
)

// validateUpstreamURLResolved: allowPrivate=false일 때 DNS 해석 결과까지 검사합니다.
// 해석 실패 시 fail-closed로 거부하고, 연결 시점 검사는 dialUpstream이 담당합니다.
func validateUpstreamURLResolved(ctx context.Context, raw string, allowPrivate bool) (*url.URL, error) {
	u, err := validateUpstreamURL(raw, allowPrivate)
	if err != nil || allowPrivate {
		return u, err
	}
	hostname := strings.Trim(u.Hostname(), "[]")
	if _, isIP := hostIP(hostname); isIP {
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
		if lookupErr != nil || len(ips) == 0 {
			return nil, errors.New("업스트림 호스트를 해석할 수 없습니다.")
		}
		for _, ip := range ips {
			addresses = append(addresses, ip.IP.String())
		}
		dnsCacheMu.Lock()
		if len(dnsCache) > 1000 {
			dnsCache = map[string]dnsCacheEntry{}
		}
		dnsCache[hostname] = dnsCacheEntry{addresses: addresses, expiresAt: time.Now().Add(60 * time.Second)}
		dnsCacheMu.Unlock()
	}
	for _, address := range addresses {
		if addr, ok := hostIP(address); ok && ipBlocked(addr, false) {
			return nil, errors.New("사설/루프백으로 해석되는 업스트림은 설정에서 차단되어 있습니다.")
		}
	}
	return u, nil
}

type allowPrivateCtxKey struct{}

// withAllowPrivateUpstream은 사설 업스트림 허용 여부를 요청 컨텍스트에 묶습니다.
// 전역 플래그로 전달하면 동시 요청끼리 서로의 설정을 덮어써, 차단 설정인
// 요청이 허용 설정인 다른 요청 틈에 사설 주소로 연결될 수 있습니다.
func withAllowPrivateUpstream(ctx context.Context, allowPrivate bool) context.Context {
	return context.WithValue(ctx, allowPrivateCtxKey{}, allowPrivate)
}

// dialUpstream은 업스트림 연결 전용 다이얼러입니다. 호스트명을 직접 해석해
// 모든 후보 IP를 검사한 뒤 검증된 IP로만 연결하므로 DNS rebinding으로
// 검증과 연결 사이에 주소가 바뀌는 우회를 막습니다.
// 컨텍스트에 허용 표시가 없으면 fail-closed(사설 차단)로 동작합니다.
func (a *App) dialUpstream(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	allowPrivate, _ := ctx.Value(allowPrivateCtxKey{}).(bool)
	if strings.TrimSuffix(strings.ToLower(host), ".") == "metadata.google.internal" {
		return nil, errors.New("메타데이터 업스트림은 허용하지 않습니다")
	}
	var candidates []netip.Addr
	if ip, ok := hostIP(host); ok {
		candidates = []netip.Addr{ip}
	} else {
		lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ips, lookupErr := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
		cancel()
		if lookupErr != nil || len(ips) == 0 {
			return nil, errors.New("업스트림 호스트를 해석할 수 없습니다")
		}
		for _, ip := range ips {
			if parsed, ok := netip.AddrFromSlice(ip.IP); ok {
				candidates = append(candidates, parsed.Unmap())
			}
		}
	}
	for _, candidate := range candidates {
		if ipBlocked(candidate, allowPrivate) {
			return nil, errors.New("차단된 업스트림 주소입니다")
		}
		// 게이트웨이 자기 자신으로의 루프 연결 차단
		if candidate.IsLoopback() && port == strconv.Itoa(a.Config.Port) {
			return nil, errors.New("게이트웨이 자신으로는 연결할 수 없습니다")
		}
	}
	dialer := net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	var lastErr error
	for _, candidate := range candidates {
		conn, dialErr := dialer.DialContext(ctx, network,
			net.JoinHostPort(candidate.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
		if ctx.Err() != nil {
			break
		}
	}
	return nil, lastErr
}

// --- 커스텀 헤더 금지 목록 ---

var forbiddenCustomHeaders = map[string]bool{
	"host": true, "connection": true, "content-length": true, "transfer-encoding": true,
	"keep-alive": true, "proxy-authenticate": true, "proxy-authorization": true,
	"te": true, "trailer": true, "upgrade": true,
	"authorization": true, "cookie": true, "x-api-key": true, "x-session-token": true,
	"x-forwarded-for": true, "x-forwarded-proto": true, "x-forwarded-host": true,
	"x-real-ip": true, "forwarded": true,
}

var headerNameRe = regexp.MustCompile(`^[!#$%&'*+\-.^_` + "`" + `|~0-9A-Za-z]+$`)

// validateCustomHeaders는 커스텀 헤더 이름·값의 주입(CRLF 등)과 개수를 검사합니다.
func validateCustomHeaders(headers map[string]string) error {
	if len(headers) > 32 {
		return errors.New("커스텀 헤더가 너무 많습니다.")
	}
	if forbidden := forbiddenCustomHeader(headers); forbidden != "" {
		return errors.New("커스텀 헤더로 사용할 수 없는 헤더입니다: " + forbidden)
	}
	for name, value := range headers {
		if !headerNameRe.MatchString(name) || len(name) > 128 {
			return errors.New("커스텀 헤더 이름이 올바르지 않습니다.")
		}
		if len(value) > 8192 || strings.ContainsAny(value, "\r\n\x00") {
			return errors.New("커스텀 헤더 값이 올바르지 않습니다.")
		}
	}
	return nil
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
	if cfg.TrustProxyHops > 0 {
		// 신뢰 홉 수만큼 오른쪽에서 건너뜁니다. 프록시가 덧붙인 항목만 신뢰하므로
		// 클라이언트가 미리 넣어 둔 앞부분 위조는 통하지 않습니다.
		parts := splitAndTrim(r.Header.Get("X-Forwarded-For"))
		index := len(parts) - cfg.TrustProxyHops
		if index >= 0 && index < len(parts) && net.ParseIP(parts[index]) != nil {
			return parts[index]
		}
		return remote
	}
	if cfg.TrustProxy {
		// 전체 신뢰 모드: 첫 항목을 쓰므로 프록시가 XFF를 덮어쓰는 환경에서만 안전합니다.
		if parts := splitAndTrim(r.Header.Get("X-Forwarded-For")); len(parts) > 0 &&
			net.ParseIP(parts[0]) != nil {
			return parts[0]
		}
		return remote
	}
	if len(cfg.TrustProxyList) > 0 && ipInList(remote, cfg.TrustProxyList) {
		parts := splitAndTrim(r.Header.Get("X-Forwarded-For"))
		// 오른쪽부터 신뢰 프록시를 건너뛰고 처음 만나는 비신뢰 주소를 씁니다.
		for i := len(parts) - 1; i >= 0; i-- {
			if !ipInList(parts[i], cfg.TrustProxyList) && net.ParseIP(parts[i]) != nil {
				return parts[i]
			}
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
		if proto := splitAndTrim(r.Header.Get("X-Forwarded-Proto")); len(proto) > 0 &&
			(proto[0] == "http" || proto[0] == "https") {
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
