// 게이트웨이 프록시: 인증·세션·속도 제한·서킷·암호화(v1/v2/필드)·압축·캐시·
// 다중 업스트림 분산·스트리밍 중계를 담당합니다.
// 요청마다 goroutine으로 처리되어 멀티코어를 사용하고, 일반 본문은 버퍼링 없이
// 스트림으로 중계합니다. 암호화·캐시 대상만 버퍼링합니다.
package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var hopByHopHeaders = map[string]bool{
	"host": true, "connection": true, "content-length": true, "transfer-encoding": true,
	"keep-alive": true, "proxy-authenticate": true, "proxy-authorization": true,
	"te": true, "trailer": true, "upgrade": true,
	"x-api-key": true, "x-session-token": true,
	"x-sunset-encrypted": true, "x-sunset-encrypt-response": true,
	"x-sunset-content-encoding": true, "x-sunset-encrypted-fields": true,
}

var idempotentMethods = map[string]bool{
	"GET": true, "HEAD": true, "PUT": true, "DELETE": true, "OPTIONS": true,
}

var textualContentRe = regexp.MustCompile(
	`^(text/|application/(json|xml|javascript|x-www-form-urlencoded)|image/svg)`)

// validateEscapedPath는 인코딩된 경로 탈출(.., %2f, %5c, 이중 인코딩, //)을 거부합니다.
func validateEscapedPath(escaped string) bool {
	if strings.ContainsAny(escaped, "\\ \t\r\n") {
		return false
	}
	segments := strings.Split(escaped, "/")
	for i, segment := range segments {
		if segment == "" {
			// 선행/후행 슬래시만 허용하고 연속 슬래시(//)는 거부합니다.
			if i != 0 && i != len(segments)-1 {
				return false
			}
			continue
		}
		decoded, err := url.PathUnescape(segment)
		if err != nil || decoded == "." || decoded == ".." ||
			strings.HasPrefix(decoded, "..;") || strings.HasPrefix(decoded, ".;") ||
			strings.ContainsAny(decoded, "/\\") {
			return false
		}
		for _, r := range decoded {
			if r < 0x20 || r == 0x7f {
				return false
			}
		}
		lower := strings.ToLower(decoded)
		if strings.Contains(lower, "%2e") || strings.Contains(lower, "%2f") ||
			strings.Contains(lower, "%5c") {
			return false
		}
	}
	return true
}

// validateUpstreamPath는 라우트 upstreamPath/healthPath의 탈출·주입을 거부합니다.
func validateUpstreamPath(path string) bool {
	if strings.ContainsAny(path, "?#") {
		return false
	}
	// 저장된 경로는 이스케이프 형태일 수 있어 같은 규칙으로 검사합니다.
	escaped := path
	if decoded, err := url.PathUnescape(path); err == nil && decoded != path {
		// %2e%2e 같은 인코딩 탈출은 validateEscapedPath가 잡습니다.
		_ = decoded
	}
	return validateEscapedPath(escaped)
}

func extractAPIKey(r *http.Request) string {
	if direct := strings.TrimSpace(r.Header.Get("X-Api-Key")); direct != "" {
		return direct
	}
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "ApiKey ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "ApiKey "))
	}
	return ""
}

// findClientByAPIKey: lastUsedAt는 클라이언트 키당 60초에 1회만, 응답 대기 없이 기록합니다.
func (a *App) findClientByAPIKey(ctx context.Context, apiKey string, clients []ClientDoc) *ClientDoc {
	hash := sha256Hex(apiKey)
	a.lastUsedMu.Lock()
	defer a.lastUsedMu.Unlock()
	for i := range clients {
		client := &clients[i]
		for j := range client.APIKeys {
			key := &client.APIKeys[j]
			if !hmac.Equal([]byte(key.Hash), []byte(hash)) {
				continue
			}
			throttleKey := client.ID + ":" + key.ID
			lastWrite := a.lastUsedAt[throttleKey]
			var lastUsedMs time.Time
			if key.LastUsedAt != nil {
				lastUsedMs, _ = time.Parse(time.RFC3339Nano, *key.LastUsedAt)
			}
			latest := lastWrite
			if lastUsedMs.After(latest) {
				latest = lastUsedMs
			}
			if time.Since(latest) >= 60*time.Second {
				a.lastUsedAt[throttleKey] = time.Now()
				now := nowIso()
				key.LastUsedAt = &now
				clientID, keyID := client.ID, key.ID
				go func() {
					fresh, err := getTyped[ClientDoc](context.Background(), a.Store, "clients", clientID)
					if err != nil || fresh == nil {
						return
					}
					for k := range fresh.APIKeys {
						if fresh.APIKeys[k].ID == keyID {
							usedAt := nowIso()
							fresh.APIKeys[k].LastUsedAt = &usedAt
							_ = putTyped(context.Background(), a.Store, "clients", clientID, *fresh)
							return
						}
					}
				}()
			}
			return client
		}
	}
	return nil
}

func (a *App) checkRateLimit(ctx context.Context, scope string, limit float64) error {
	if limit <= 0 {
		return nil
	}
	nowMs := time.Now().UnixMilli()
	windowStart := nowMs / 60000
	key := fmt.Sprintf("rl:%s:%d", scope, windowStart)
	count, err := a.Kv.Increment(ctx, key, 130)
	if err != nil {
		if a.Kv.Kind() == "redis" {
			// 공유 저장소 장애 시 제한 없는 통과를 허용하지 않습니다.
			return &ApiError{Status: 503, Code: "RATE_LIMIT_UNAVAILABLE",
				Message: "속도 제한 서비스를 일시적으로 사용할 수 없습니다.", RetryAfter: 5}
		}
		return nil
	}
	// 고정 윈도우 경계에서 2배 버스트가 나지 않도록 이전 윈도우를 가중 반영합니다.
	effective := float64(count)
	if raw, ok, getErr := a.Kv.Get(ctx,
		fmt.Sprintf("rl:%s:%d", scope, windowStart-1)); getErr == nil && ok {
		if prev, parseErr := strconv.ParseFloat(raw, 64); parseErr == nil {
			elapsedFraction := float64(nowMs%60000) / 60000
			effective += prev * (1 - elapsedFraction)
		}
	}
	if effective > limit {
		retryAfter := 60 - int((time.Now().UnixMilli()%60000)/1000)
		if retryAfter < 1 {
			retryAfter = 1
		}
		return &ApiError{
			Status: 429, Code: "RATE_LIMITED",
			Message:    "속도 제한을 초과했습니다. 잠시 후 다시 시도하십시오.",
			RetryAfter: retryAfter,
		}
	}
	return nil
}

// --- 서킷 브레이커(업스트림 단위) ---

func circuitKey(slug, upstreamURL string) string {
	return slug + "|" + upstreamURL
}

func (a *App) recordCircuitFailure(key string, threshold, resetMs float64) {
	a.Circuits.mu.Lock()
	circuit := a.Circuits.circuits[key]
	if circuit == nil {
		circuit = &CircuitState{}
		a.Circuits.circuits[key] = circuit
	}
	circuit.Failures++
	circuit.HalfOpenInFlight = false
	if threshold > 0 && float64(circuit.Failures) >= threshold {
		circuit.OpenUntil = time.Now().UnixMilli() + int64(resetMs)
	}
	a.Circuits.mu.Unlock()
	a.Sync.MarkCircuitDirty(key)
}

func (a *App) recordCircuitSuccess(key string) {
	a.Circuits.mu.Lock()
	circuit := a.Circuits.circuits[key]
	if circuit == nil {
		circuit = &CircuitState{}
		a.Circuits.circuits[key] = circuit
	}
	changed := circuit.Failures != 0 || circuit.OpenUntil != 0
	circuit.Failures = 0
	circuit.OpenUntil = 0
	circuit.HalfOpenInFlight = false
	a.Circuits.mu.Unlock()
	if changed {
		a.Sync.MarkCircuitDirty(key)
	}
}

// --- 업스트림 선택(가중 라운드로빈 + 헬스/서킷 제외) ---

type upstreamCandidate struct {
	upstream UpstreamDoc
	base     *url.URL
	key      string
}

type upstreamSelection struct {
	candidate  *upstreamCandidate
	reason     string // "circuit" | "unhealthy" | "invalid"
	retryAfter int
	message    string
}

func (a *App) selectUpstream(ctx context.Context, route *RouteDoc, allowPrivate bool) upstreamSelection {
	var enabled []UpstreamDoc
	for _, upstream := range routeUpstreams(route) {
		if upstream.Enabled {
			enabled = append(enabled, upstream)
		}
	}
	var candidates []*upstreamCandidate
	invalidMessage := ""
	for _, upstream := range enabled {
		base, err := validateUpstreamURLResolved(ctx, upstream.URL, allowPrivate)
		if err != nil {
			invalidMessage = err.Error()
			continue
		}
		candidates = append(candidates, &upstreamCandidate{
			upstream: upstream, base: base, key: circuitKey(route.Slug, upstream.URL),
		})
	}
	if len(candidates) == 0 {
		reason := "invalid"
		if len(enabled) == 0 {
			reason = "unhealthy"
		}
		return upstreamSelection{reason: reason, retryAfter: 1, message: invalidMessage}
	}
	for _, candidate := range candidates {
		a.Sync.PullCircuit(ctx, candidate.key)
	}

	a.Circuits.mu.Lock()
	defer a.Circuits.mu.Unlock()
	var healthy []*upstreamCandidate
	for _, candidate := range candidates {
		health, ok := a.Circuits.health[candidate.key]
		if !ok && candidate.upstream.LastHealthStatus != nil {
			health = *candidate.upstream.LastHealthStatus
		}
		if health != "down" {
			healthy = append(healthy, candidate)
		}
	}
	if len(healthy) == 0 {
		return upstreamSelection{reason: "unhealthy", retryAfter: 5}
	}
	now := time.Now().UnixMilli()
	var eligible []*upstreamCandidate
	for _, candidate := range healthy {
		circuit := a.Circuits.circuits[candidate.key]
		if circuit == nil {
			circuit = &CircuitState{}
			a.Circuits.circuits[candidate.key] = circuit
		}
		if circuit.OpenUntil > now {
			continue
		}
		if circuit.OpenUntil != 0 && circuit.HalfOpenInFlight {
			continue
		}
		eligible = append(eligible, candidate)
	}
	if len(eligible) == 0 {
		soonest := int64(1<<62 - 1)
		for _, candidate := range healthy {
			if openUntil := a.Circuits.circuits[candidate.key].OpenUntil; openUntil < soonest {
				soonest = openUntil
			}
		}
		retryAfter := int((soonest - now + 999) / 1000)
		if retryAfter < 1 {
			retryAfter = 1
		}
		return upstreamSelection{reason: "circuit", retryAfter: retryAfter}
	}
	// 부드러운 가중 라운드로빈(nginx 방식).
	totalWeight := 0
	for _, candidate := range eligible {
		totalWeight += candidate.upstream.Weight
	}
	var picked *upstreamCandidate
	bestCurrent := -1 << 30
	for _, candidate := range eligible {
		current := a.Circuits.lbWeight[candidate.key] + candidate.upstream.Weight
		a.Circuits.lbWeight[candidate.key] = current
		if current > bestCurrent {
			bestCurrent = current
			picked = candidate
		}
	}
	a.Circuits.lbWeight[picked.key] -= totalWeight
	circuit := a.Circuits.circuits[picked.key]
	if circuit.OpenUntil != 0 && circuit.OpenUntil <= now {
		circuit.HalfOpenInFlight = true
	}
	return upstreamSelection{candidate: picked}
}

// --- 본문 준비(암호화·압축·필드·멀티파트·스트림) ---

type preparedBody struct {
	bytes             []byte
	reader            io.Reader
	contentType       string
	hasContentType    bool
	contentLength     int64 // -1: 알 수 없음, 0: 본문 없음
	transferType      string
	encrypted         bool
	encryptionVersion string
	key               []byte
	replayable        bool
	// decompressed: 표준 Content-Encoding(gzip)을 게이트웨이가 해제했으므로
	// 업스트림에는 Content-Encoding 표기를 보내지 않습니다.
	decompressed    bool
	validationError *ApiError
}

func (p *preparedBody) bodyReader() io.Reader {
	if p.reader != nil {
		return p.reader
	}
	if p.bytes != nil {
		return bytes.NewReader(p.bytes)
	}
	return nil
}

func (a *App) clientKeyOrThrow(client *ClientDoc) ([]byte, error) {
	if client == nil || client.EncryptionKeyEncrypted == nil {
		return nil, &ApiError{Status: 400, Code: "ENCRYPTION_KEY_MISSING",
			Message: "클라이언트 암호화 키가 발급되지 않았습니다."}
	}
	key, err := a.KeyCache.Resolve(client, a.Config.JWTSecret)
	if err != nil || key == nil {
		return nil, &ApiError{Status: 400, Code: "ENCRYPTION_KEY_INVALID",
			Message: "클라이언트 암호화 키를 읽을 수 없습니다."}
	}
	return key, nil
}

func decryptFieldValue(frameB64URL string, key, aad []byte) (any, error) {
	frame, err := base64.RawURLEncoding.DecodeString(frameB64URL)
	if err != nil {
		// 패딩이 있는 base64url도 수용합니다.
		frame, err = base64.URLEncoding.DecodeString(frameB64URL)
		if err != nil {
			return nil, err
		}
	}
	plaintext, err := decryptV2Frame(frame, key, aad)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(plaintext))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return string(plaintext), nil
	}
	return value, nil
}

func applyFieldDecryption(payload map[string]any, fields []string, key, aad []byte) error {
	for _, field := range fields {
		var segments []string
		for _, segment := range strings.Split(field, ".") {
			if segment != "" {
				segments = append(segments, segment)
			}
		}
		if len(segments) == 0 {
			continue
		}
		var cursor any = payload
		for _, segment := range segments[:len(segments)-1] {
			container, ok := cursor.(map[string]any)
			if !ok {
				return &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
					Message: "암호화 필드 경로가 올바르지 않습니다: " + field}
			}
			cursor = container[segment]
		}
		container, ok := cursor.(map[string]any)
		if !ok {
			return &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "암호화 필드 경로가 올바르지 않습니다: " + field}
		}
		last := segments[len(segments)-1]
		value, ok := container[last].(map[string]any)
		if !ok {
			return &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "암호화 필드 형식이 올바르지 않습니다: " + field}
		}
		enc, ok := value["$enc"].(string)
		if !ok {
			return &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "암호화 필드 형식이 올바르지 않습니다: " + field}
		}
		decrypted, err := decryptFieldValue(enc, key, aad)
		if err != nil {
			return &ApiError{Status: 400, Code: "DECRYPTION_FAILED",
				Message: "필드 복호화에 실패했습니다: " + field}
		}
		container[last] = decrypted
	}
	return nil
}

var errBodyTooLarge = errors.New("본문 용량 제한을 초과했습니다.")

type limitReader struct {
	reader io.Reader
	limit  int64
	total  int64
}

func (l *limitReader) Read(p []byte) (int, error) {
	n, err := l.reader.Read(p)
	l.total += int64(n)
	if l.total > l.limit {
		return n, errBodyTooLarge
	}
	return n, err
}

// bufferedLimit: 암호화·압축처럼 메모리에 올려야 하는 본문의 상한입니다.
// 스트리밍 본문 상한(BodyLimitBytes)이 커도 버퍼링은 이 값을 넘지 않습니다.
func (a *App) bufferedLimit() int64 {
	if a.Config.BodyLimitBytes > 32*1024*1024 {
		return 32 * 1024 * 1024
	}
	return a.Config.BodyLimitBytes
}

func (a *App) readBufferedBody(r *http.Request) ([]byte, error) {
	limit := a.bufferedLimit()
	body, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > limit {
		return nil, &ApiError{Status: 413, Code: "BODY_TOO_LARGE",
			Message: "본문 용량 제한을 초과했습니다."}
	}
	return body, nil
}

func gunzipBytes(data []byte, limit int64) ([]byte, error) {
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	out, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(out)) > limit {
		return nil, errBodyTooLarge
	}
	return out, nil
}

// 표준 Content-Encoding 해석: gzip 층 수와, 해제할 수 없는 인코딩(br 등)
// 포함 여부를 반환합니다. 인코딩은 적용 순서대로 나열되므로 gzip이 여러 번
// 나오면 그만큼 겹쳐 해제합니다. identity와 빈 값은 인코딩 없음입니다.
//
// 전용 헤더 X-Sunset-Content-Encoding: gzip은 의미가 다릅니다. 암호화
// 본문에서는 compress-then-encrypt의 안쪽 층(복호화 후 해제)이고,
// 표준 Content-Encoding: gzip은 암호문 바깥층(복호화 전 해제)입니다.
// 둘 다 오면 바깥층부터 해제하고 복호화한 뒤 안쪽 층을 해제합니다.
func parseContentEncoding(r *http.Request) (gzipLayers int, unsupported bool) {
	for _, value := range r.Header.Values("Content-Encoding") {
		for _, coding := range strings.Split(value, ",") {
			switch strings.ToLower(strings.TrimSpace(coding)) {
			case "", "identity":
			case "gzip", "x-gzip":
				gzipLayers++
			default:
				unsupported = true
			}
		}
	}
	return gzipLayers, unsupported
}

func contentEncodingInvalidError() *ApiError {
	return &ApiError{Status: 400, Code: "CONTENT_ENCODING_INVALID",
		Message: "gzip 본문을 해제할 수 없습니다."}
}

// gunzipLayer는 gzip 한 층을 해제합니다. 깨진 gzip은 400, 해제 후 상한
// 초과는 413으로 구분합니다.
func gunzipLayer(data []byte, limit int64) ([]byte, error) {
	out, err := gunzipBytes(data, limit)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			return nil, &ApiError{Status: 413, Code: "BODY_TOO_LARGE",
				Message: "본문 용량 제한을 초과했습니다."}
		}
		return nil, contentEncodingInvalidError()
	}
	return out, nil
}

// isCorruptGzipError는 스트림 해제 중 깨진 gzip으로 볼 수 있는 오류인지 봅니다.
func isCorruptGzipError(err error) bool {
	if errors.Is(err, gzip.ErrHeader) || errors.Is(err, gzip.ErrChecksum) {
		return true
	}
	var corrupt flate.CorruptInputError
	return errors.As(err, &corrupt)
}

func isMultipartRequest(r *http.Request) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return err == nil && mediaType == "multipart/form-data"
}

// prepareMultipart는 body(표준 Content-Encoding gzip이면 해제된 스트림)를
// 파트 단위로 검사하며 새 경계로 다시 써서 중계합니다. gzipEncoded면
// 해제 중 깨진 gzip을 400 CONTENT_ENCODING_INVALID로 보고합니다.
func (a *App) prepareMultipart(
	r *http.Request, snapshot *Snapshot, body io.Reader, gzipEncoded bool,
) (*preparedBody, error) {
	maxBytes := int64(clampSettingNumber(snapshot.Settings,
		"upload.maxBytes", 10*1024*1024, 1, 1024*1024*1024))
	allowed := settingStringList(snapshot.Settings, "upload.allowedExtensions")
	_, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || params["boundary"] == "" {
		return nil, errors.New("멀티파트 경계를 찾을 수 없습니다")
	}
	// 파트 내용 합계는 아래에서 maxBytes로 제한하고, 경계 탐색이 읽는
	// 전체 스트림도 헤더 여유를 더한 상한으로 묶어 gzip 폭탄을 막습니다.
	reader := multipart.NewReader(
		&limitReader{reader: body, limit: maxBytes + 1024*1024}, params["boundary"])
	checkExtension := func(filename string) error {
		ext := ""
		if parts := strings.Split(filename, "."); len(parts) > 0 {
			ext = strings.ToLower(parts[len(parts)-1])
		}
		if len(allowed) == 0 || !contains(allowed, ext) {
			return &ApiError{Status: 400, Code: "UPLOAD_EXTENSION_NOT_ALLOWED",
				Message: "허용되지 않은 파일 확장자입니다: ." + ext}
		}
		return nil
	}
	// 첫 파트는 미리 확인해 확장자 위반을 업스트림 연결 전에 400으로 거부합니다.
	first, firstErr := reader.NextPart()
	if firstErr != nil && firstErr != io.EOF {
		if gzipEncoded && isCorruptGzipError(firstErr) {
			return nil, contentEncodingInvalidError()
		}
		if errors.Is(firstErr, errBodyTooLarge) {
			return nil, &ApiError{Status: 413, Code: "UPLOAD_TOO_LARGE",
				Message: "업로드 용량 제한을 초과했습니다."}
		}
		return nil, firstErr
	}
	if first != nil && first.FileName() != "" {
		if err := checkExtension(first.FileName()); err != nil {
			return nil, err
		}
	}

	boundaryBytes := make([]byte, 16)
	_, _ = rand.Read(boundaryBytes)
	boundary := fmt.Sprintf("----sunset%x", boundaryBytes)
	prepared := &preparedBody{
		contentType: "multipart/form-data; boundary=" + boundary, hasContentType: true,
		contentLength: -1, transferType: "multipart",
		encryptionVersion: "none", replayable: false,
	}
	pipeReader, pipeWriter := io.Pipe()
	prepared.reader = pipeReader
	// 클라이언트 연결이 끊기면 파이프를 닫아 고루틴이 남지 않게 합니다.
	go func() {
		<-r.Context().Done()
		_ = pipeReader.CloseWithError(r.Context().Err())
	}()
	go func() {
		writer := multipart.NewWriter(pipeWriter)
		_ = writer.SetBoundary(boundary)
		var total int64
		fileCount := 0
		partCount := 0
		part := first
		sanitizeName := func(name string) string {
			return strings.NewReplacer(`"`, "_", "\r", "_", "\n", "_").Replace(name)
		}
		for part != nil {
			partCount++
			if partCount > 100 {
				apiErr := &ApiError{Status: 400, Code: "UPLOAD_TOO_MANY_PARTS",
					Message: "멀티파트 파트가 너무 많습니다."}
				prepared.validationError = apiErr
				_ = pipeWriter.CloseWithError(apiErr)
				return
			}
			filename := part.FileName()
			header := textproto.MIMEHeader{}
			if filename != "" {
				fileCount++
				if fileCount > 20 {
					apiErr := &ApiError{Status: 400, Code: "UPLOAD_TOO_MANY_FILES",
						Message: "파일은 최대 20개까지 업로드할 수 있습니다."}
					prepared.validationError = apiErr
					_ = pipeWriter.CloseWithError(apiErr)
					return
				}
				if err := checkExtension(filename); err != nil {
					prepared.validationError = err.(*ApiError)
					_ = pipeWriter.CloseWithError(err)
					return
				}
				// 경로 탈출 파일명은 베이스 이름만 남깁니다.
				baseName := filename
				if idx := strings.LastIndexAny(baseName, "/\\"); idx >= 0 {
					baseName = baseName[idx+1:]
				}
				if baseName == "" || baseName == "." || baseName == ".." {
					baseName = "upload"
				}
				header.Set("Content-Disposition",
					fmt.Sprintf(`form-data; name="%s"; filename="%s"`,
						sanitizeName(part.FormName()), sanitizeName(baseName)))
				contentType := part.Header.Get("Content-Type")
				if contentType == "" || strings.ContainsAny(contentType, "\r\n") {
					contentType = "application/octet-stream"
				}
				header.Set("Content-Type", contentType)
			} else {
				header.Set("Content-Disposition",
					fmt.Sprintf(`form-data; name="%s"`, sanitizeName(part.FormName())))
			}
			partWriter, err := writer.CreatePart(header)
			if err != nil {
				_ = pipeWriter.CloseWithError(err)
				return
			}
			// 파일·텍스트 필드 모두 전체 용량 제한에 포함합니다.
			remaining := maxBytes - total
			written, copyErr := io.Copy(partWriter, io.LimitReader(part, remaining+1))
			total += written
			if total > maxBytes {
				apiErr := &ApiError{Status: 413, Code: "UPLOAD_TOO_LARGE",
					Message: "업로드 용량 제한을 초과했습니다."}
				prepared.validationError = apiErr
				_ = pipeWriter.CloseWithError(apiErr)
				return
			}
			if copyErr != nil {
				// 깨진 gzip·용량 초과는 업스트림 오류가 아니라 클라이언트
				// 오류로 보고합니다(validationError가 응답을 결정합니다).
				switch {
				case gzipEncoded && isCorruptGzipError(copyErr):
					prepared.validationError = contentEncodingInvalidError()
				case errors.Is(copyErr, errBodyTooLarge):
					prepared.validationError = &ApiError{Status: 413, Code: "UPLOAD_TOO_LARGE",
						Message: "업로드 용량 제한을 초과했습니다."}
				}
				_ = pipeWriter.CloseWithError(copyErr)
				return
			}
			part, err = reader.NextPart()
			if err == io.EOF {
				part = nil
			} else if err != nil {
				switch {
				case gzipEncoded && isCorruptGzipError(err):
					prepared.validationError = contentEncodingInvalidError()
				case errors.Is(err, errBodyTooLarge):
					prepared.validationError = &ApiError{Status: 413, Code: "UPLOAD_TOO_LARGE",
						Message: "업로드 용량 제한을 초과했습니다."}
				}
				_ = pipeWriter.CloseWithError(err)
				return
			}
		}
		if err := writer.Close(); err != nil {
			_ = pipeWriter.CloseWithError(err)
			return
		}
		_ = pipeWriter.Close()
	}()
	return prepared, nil
}

func (a *App) prepareBody(
	r *http.Request, route *RouteDoc, client *ClientDoc, snapshot *Snapshot,
) (*preparedBody, error) {
	method := strings.ToUpper(r.Method)
	mode := normalizeEncryptionMode(route)
	encryptedHeader := r.Header.Get("X-Sunset-Encrypted")
	fieldsHeader := r.Header.Get("X-Sunset-Encrypted-Fields")
	// 전용 헤더: 암호화 안쪽 층(암호화 없으면 본문 자체)의 gzip 선언.
	gzipRequest := strings.EqualFold(
		strings.TrimSpace(r.Header.Get("X-Sunset-Content-Encoding")), "gzip")
	// 표준 헤더: 전송 인코딩이라 암호문 바깥층까지 포함해 가장 먼저 해제합니다.
	standardGzipLayers, unsupportedEncoding := parseContentEncoding(r)
	var fields []string
	for _, field := range strings.Split(fieldsHeader, ",") {
		if field = strings.TrimSpace(field); field != "" {
			fields = append(fields, field)
		}
	}
	if len(fields) > 64 {
		return nil, &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
			Message: "암호화 필드가 너무 많습니다."}
	}
	for _, field := range fields {
		segments := strings.Split(field, ".")
		if len(segments) > 16 {
			return nil, &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "암호화 필드 경로가 너무 깊습니다."}
		}
		for _, segment := range segments {
			if segment == "__proto__" || segment == "constructor" ||
				segment == "prototype" || len(segment) > 128 {
				return nil, &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
					Message: "암호화 필드 경로가 올바르지 않습니다."}
			}
		}
	}
	version := "none"
	switch {
	case encryptedHeader == "v2":
		version = "v2"
	case encryptedHeader == "aes-256-gcm":
		version = "v1"
	case encryptedHeader != "":
		return nil, &ApiError{Status: 400, Code: "ENCRYPTED_BODY_INVALID",
			Message: "지원하지 않는 암호화 방식입니다: " + encryptedHeader}
	case len(fields) > 0:
		version = "field"
	}

	hasBodyMethod := method != "GET" && method != "HEAD"
	if mode == "off" && version != "none" {
		return nil, &ApiError{Status: 400, Code: "ENCRYPTION_NOT_ALLOWED",
			Message: "이 라우트는 본문 암호화를 허용하지 않습니다(TLS 평문 전용)."}
	}
	if mode == "required" && hasBodyMethod && version != "v1" && version != "v2" {
		return nil, &ApiError{Status: 400, Code: "ENCRYPTION_REQUIRED",
			Message: "이 라우트는 본문 암호화가 필요합니다."}
	}

	empty := &preparedBody{
		transferType: "general", encryptionVersion: "none",
		replayable: true, contentLength: 0,
	}
	if isMultipartRequest(r) {
		if version != "none" {
			return nil, &ApiError{Status: 400, Code: "ENCRYPTED_BODY_INVALID",
				Message: "멀티파트 본문은 암호화할 수 없습니다."}
		}
		if unsupportedEncoding {
			// 파트를 검사해야 하므로 해제할 수 없는 인코딩은 통과시키지 않습니다.
			return nil, &ApiError{Status: 400, Code: "CONTENT_ENCODING_INVALID",
				Message: "지원하지 않는 Content-Encoding입니다."}
		}
		// 표준 gzip(바깥층)과 전용 헤더 gzip(안쪽 층)을 스트림으로 해제합니다.
		layers := standardGzipLayers
		if gzipRequest {
			layers++
		}
		body := io.Reader(r.Body)
		for i := 0; i < layers; i++ {
			gzipReader, err := gzip.NewReader(body)
			if err != nil {
				return nil, contentEncodingInvalidError()
			}
			// 멀티파트 중계 고루틴이 비동기로 읽으므로 여기서 닫지 않습니다.
			body = gzipReader
		}
		prepared, err := a.prepareMultipart(r, snapshot, body, layers > 0)
		if err != nil {
			return nil, err
		}
		prepared.decompressed = standardGzipLayers > 0
		return prepared, nil
	}
	if !hasBodyMethod {
		return empty, nil
	}

	originalContentType := r.Header.Get("Content-Type")
	if unsupportedEncoding && (version != "none" || gzipRequest || standardGzipLayers > 0) {
		// 본문을 해석해야 하거나 gzip과 섞인 경우, 해제할 수 없는 인코딩은
		// 거부합니다. 평문 단독이면 업스트림 계약으로 보고 그대로 통과시킵니다.
		return nil, &ApiError{Status: 400, Code: "CONTENT_ENCODING_INVALID",
			Message: "지원하지 않는 Content-Encoding입니다."}
	}
	buffered := version != "none" || gzipRequest || standardGzipLayers > 0
	if !buffered {
		// 일반 본문은 버퍼링 없이 스트림으로 중계합니다.
		if r.ContentLength == 0 {
			return &preparedBody{
				contentType: originalContentType, hasContentType: originalContentType != "",
				transferType: "general", encryptionVersion: "none",
				replayable: false, contentLength: 0,
			}, nil
		}
		return &preparedBody{
			reader:         &limitReader{reader: r.Body, limit: a.Config.BodyLimitBytes},
			contentType:    originalContentType,
			hasContentType: originalContentType != "",
			contentLength:  r.ContentLength,
			transferType:   "general", encryptionVersion: "none", replayable: false,
		}, nil
	}

	raw, err := a.readBufferedBody(r)
	if err != nil {
		return nil, err
	}
	// 표준 Content-Encoding은 바깥층이므로 복호화·파싱 전에 먼저 해제합니다.
	for i := 0; i < standardGzipLayers; i++ {
		raw, err = gunzipLayer(raw, a.bufferedLimit())
		if err != nil {
			return nil, err
		}
	}
	// Node판 JSON 파서는 content-type이 application/json인 본문을 먼저 검증합니다.
	// 전용 헤더 gzip의 안쪽 층이 남은 평문·필드 본문은 각 분기에서 해제 후 검증합니다.
	innerGzipPending := gzipRequest && version != "v1" && version != "v2"
	if !innerGzipPending && strings.HasPrefix(originalContentType, "application/json") &&
		len(bytes.TrimSpace(raw)) > 0 && !json.Valid(raw) {
		return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
	}

	if version == "v1" || version == "v2" {
		key, err := a.clientKeyOrThrow(client)
		if err != nil {
			return nil, err
		}
		var plaintext []byte
		if version == "v2" {
			plaintext, err = decryptV2Frame(raw, key, v2Aad(route.Slug, clientAppID(client)))
			if err != nil {
				return nil, &ApiError{Status: 400, Code: "DECRYPTION_FAILED",
					Message: "본문 복호화에 실패했습니다."}
			}
		} else {
			var envelope bodyEnvelope
			if err := json.Unmarshal(raw, &envelope); err != nil ||
				envelope.IV == "" || envelope.Tag == "" || envelope.Data == "" {
				return nil, &ApiError{Status: 400, Code: "ENCRYPTED_BODY_INVALID",
					Message: "암호화 본문 형식이 올바르지 않습니다."}
			}
			plaintext, err = decryptBody(envelope, key)
			if err != nil {
				return nil, &ApiError{Status: 400, Code: "DECRYPTION_FAILED",
					Message: "본문 복호화에 실패했습니다."}
			}
		}
		// 압축 순서: compress-then-encrypt이므로 복호화 후 안쪽 층을 gunzip합니다.
		if gzipRequest {
			plaintext, err = gunzipLayer(plaintext, a.bufferedLimit())
			if err != nil {
				return nil, err
			}
		}
		contentType := originalContentType
		if contentType == "" || strings.HasPrefix(contentType, v2ContentType) {
			contentType = "application/json"
		}
		return &preparedBody{
			bytes: plaintext, contentType: contentType, hasContentType: true,
			contentLength: int64(len(plaintext)), transferType: "general",
			encrypted: true, encryptionVersion: version, key: key, replayable: true,
			decompressed: standardGzipLayers > 0,
		}, nil
	}

	if version == "field" {
		key, err := a.clientKeyOrThrow(client)
		if err != nil {
			return nil, err
		}
		if gzipRequest {
			raw, err = gunzipLayer(raw, a.bufferedLimit())
			if err != nil {
				return nil, err
			}
			if strings.HasPrefix(originalContentType, "application/json") &&
				len(bytes.TrimSpace(raw)) > 0 && !json.Valid(raw) {
				return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
			}
		}
		if err := rejectDuplicateJSONKeys(raw); err != nil {
			return nil, &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "필드 암호화 본문 형식이 올바르지 않습니다."}
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		var payload map[string]any
		if err := decoder.Decode(&payload); err != nil || payload == nil {
			return nil, &ApiError{Status: 400, Code: "ENCRYPTED_FIELD_INVALID",
				Message: "필드 암호화 본문은 JSON 객체여야 합니다."}
		}
		if err := applyFieldDecryption(payload, fields, key, v2Aad(route.Slug, clientAppID(client))); err != nil {
			return nil, err
		}
		body, err := marshalNoEscape(payload)
		if err != nil {
			return nil, err
		}
		return &preparedBody{
			bytes: body, contentType: "application/json", hasContentType: true,
			contentLength: int64(len(body)), transferType: "general",
			encrypted: true, encryptionVersion: "field", key: key, replayable: true,
			decompressed: standardGzipLayers > 0,
		}, nil
	}

	// gzip 평문 요청: 표준 바깥층은 위에서 해제했고 전용 헤더 층만 남았습니다.
	plaintext := raw
	if gzipRequest {
		plaintext, err = gunzipLayer(raw, a.bufferedLimit())
		if err != nil {
			return nil, err
		}
		if strings.HasPrefix(originalContentType, "application/json") &&
			len(bytes.TrimSpace(plaintext)) > 0 && !json.Valid(plaintext) {
			return nil, badRequestError("JSON 본문 형식이 올바르지 않습니다.", "")
		}
	}
	return &preparedBody{
		bytes: plaintext, contentType: originalContentType,
		hasContentType: originalContentType != "",
		contentLength:  int64(len(plaintext)), transferType: "general",
		encryptionVersion: "none", replayable: true,
		decompressed: standardGzipLayers > 0,
	}, nil
}

func clientAppID(client *ClientDoc) string {
	if client == nil {
		return ""
	}
	return client.AppID
}

// stripGatewayCookie는 게이트웨이 관리자 세션 쿠키(sunset_token)를 제거합니다.
// 업스트림 운영자에게 관리자 JWT가 넘어가면 안 되므로, 클라이언트 앱의
// 다른 쿠키는 그대로 두고 이 쿠키만 골라냅니다.
func stripGatewayCookie(values []string) []string {
	var out []string
	for _, value := range values {
		var kept []string
		for _, pair := range strings.Split(value, ";") {
			name, _, _ := strings.Cut(strings.TrimSpace(pair), "=")
			if strings.EqualFold(name, "sunset_token") {
				continue
			}
			if strings.TrimSpace(pair) != "" {
				kept = append(kept, strings.TrimSpace(pair))
			}
		}
		if len(kept) > 0 {
			out = append(out, strings.Join(kept, "; "))
		}
	}
	return out
}

func (a *App) buildUpstreamHeaders(
	r *http.Request, rc *requestContext, route *RouteDoc, client *ClientDoc,
	prepared *preparedBody, trace traceContext,
) http.Header {
	headers := http.Header{}
	for name, values := range r.Header {
		lower := strings.ToLower(name)
		if hopByHopHeaders[lower] || lower == "content-type" ||
			(lower == "content-encoding" && prepared.decompressed) ||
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
			if len(values) == 0 {
				continue
			}
		}
		headers[http.CanonicalHeaderKey(name)] = append([]string{}, values...)
	}
	if prepared.hasContentType {
		headers.Set("Content-Type", prepared.contentType)
	}
	for name, value := range route.Headers {
		// 구 DB에 남은 CRLF 포함 헤더도 업스트림으로 보내지 않습니다.
		if validateCustomHeaders(map[string]string{name: value}) != nil {
			continue
		}
		headers.Set(name, value)
	}
	if prepared.decompressed {
		// 해제한 본문에 인코딩 표기가 남으면 업스트림이 다시 해제하려 합니다.
		headers.Del("Content-Encoding")
	}
	headers.Set("X-Request-Id", rc.RequestID)
	headers.Set("Traceparent", formatTraceparent(trace))
	headers.Set("X-Sunset-Route", route.Slug)
	if client != nil {
		headers.Set("X-Sunset-Client-App", client.AppID)
	}
	headers.Set("X-Forwarded-For", rc.ClientIP)
	headers.Set("X-Forwarded-Proto", rc.Protocol)
	if host := r.Host; host != "" {
		headers.Set("X-Forwarded-Host", host)
	}
	return headers
}

func sanitizeLogValue(value string, maxLen int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, value)
	if len([]rune(cleaned)) > maxLen {
		cleaned = string([]rune(cleaned)[:maxLen])
	}
	return cleaned
}

func sanitizeLogPtr(value *string, maxLen int) *string {
	if value == nil {
		return nil
	}
	cleaned := sanitizeLogValue(*value, maxLen)
	return &cleaned
}

func baseLog(r *http.Request, rc *requestContext, slug, path string, trace traceContext) RequestLogDoc {
	cacheHit := false
	return RequestLogDoc{
		ID: newID(), RequestID: rc.RequestID, CreatedAt: nowIso(),
		RouteSlug: sanitizeLogValue(slug, 128), Method: strings.ToUpper(r.Method),
		Path:         sanitizeLogValue(path, 2048),
		TransferType: "general", EncryptionVersion: "none",
		TraceID: &trace.TraceID, CacheHit: &cacheHit,
		Protocol:         rc.Protocol,
		ClientApp:        sanitizeLogPtr(headerPtr(r, "X-Client-App"), 128),
		ClientAppVersion: sanitizeLogPtr(headerPtr(r, "X-Client-App-Version"), 64),
		ClientOS:         sanitizeLogPtr(headerPtr(r, "X-Client-Os"), 64),
		ClientOSVersion:  sanitizeLogPtr(headerPtr(r, "X-Client-Os-Version"), 64),
		ClientDevice:     sanitizeLogPtr(headerPtr(r, "X-Client-Device"), 128),
		IP:               rc.ClientIP, UserAgent: sanitizeLogPtr(headerPtr(r, "User-Agent"), 512),
	}
}

// 세션 발급: API 키 인증 후 세션 토큰 발급(Redis 또는 메모리, TTL은 설정 session.ttlMinutes)
func (a *App) handleCreateSession(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
	apiKey := extractAPIKey(r)
	if apiKey == "" {
		return &ApiError{Status: 401, Code: "API_KEY_REQUIRED", Message: "API 키가 필요합니다."}
	}
	ctx := r.Context()
	snapshot, err := a.Snapshot.Get(ctx)
	if err != nil {
		return err
	}
	client := a.findClientByAPIKey(ctx, apiKey, snapshot.Clients)
	if client == nil || !client.Enabled {
		return &ApiError{Status: 401, Code: "API_KEY_INVALID",
			Message: "API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다."}
	}
	if err := a.checkRateLimit(ctx, "session:"+client.ID, 120); err != nil {
		return err
	}
	ttlMinutes := clampSettingNumber(snapshot.Settings, "session.ttlMinutes", 30, 1, 10080)
	random := make([]byte, 24)
	if _, err := rand.Read(random); err != nil {
		return err
	}
	sessionToken := "sess_" + base64.RawURLEncoding.EncodeToString(random)
	expiresAt := isoOf(time.Now().Add(time.Duration(ttlMinutes * float64(time.Minute))))
	payload, _ := marshalNoEscape(map[string]any{"clientId": client.ID})
	if err := a.Kv.Set(ctx, "session:"+sessionToken, string(payload), ttlMinutes*60); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"sessionToken": sessionToken, "expiresAt": expiresAt})
	return nil
}

func (a *App) handleProxy(w http.ResponseWriter, r *http.Request, rc *requestContext) error {
	startedAt := time.Now()
	// /gw/:slug/rest 분리(디코딩 경로 기준, 업스트림에는 인코딩 경로 전달)
	trimmed := strings.TrimPrefix(r.URL.Path, "/gw/")
	slug, rest := trimmed, ""
	if index := strings.Index(trimmed, "/"); index >= 0 {
		slug, rest = trimmed[:index], trimmed[index:]
	}
	escapedTrimmed := strings.TrimPrefix(r.URL.EscapedPath(), "/gw/")
	escapedRest := ""
	if index := strings.Index(escapedTrimmed, "/"); index >= 0 {
		escapedRest = escapedTrimmed[index:]
	}
	trace := resolveTraceContext(r.Header.Get("Traceparent"))
	log := baseLog(r, rc, slug, "/gw/"+slug+rest, trace)
	logged := false
	finishLog := func(statusCode int, errorMessage *string) {
		if logged {
			return
		}
		logged = true
		log.StatusCode = statusCode
		log.DurationMs = time.Since(startedAt).Milliseconds()
		log.Error = errorMessage
		a.Metrics.Inc("encryption_requests", map[string]string{"version": log.EncryptionVersion}, 1)
		a.enqueueRequestLog(log)
		attributes := map[string]any{
			"http.request.method":       log.Method,
			"http.response.status_code": statusCode,
			"sunset.route":              slug,
			"sunset.encryption_version": log.EncryptionVersion,
		}
		if log.ClientAppID != nil {
			attributes["sunset.client_app"] = *log.ClientAppID
		}
		a.Tracer.Record(spanRecord{
			Trace: trace, Name: log.Method + " /gw/" + slug,
			StartMs: startedAt.UnixMilli(), EndMs: time.Now().UnixMilli(),
			StatusCode: statusCode, Attributes: attributes,
		})
	}
	gatewayHeaders := func() {
		w.Header().Set("X-Sunset-Request-Id", rc.RequestID)
		w.Header().Set("X-Sunset-Route", slug)
		w.Header().Set("X-Sunset-Duration-Ms", strconv.FormatInt(time.Since(startedAt).Milliseconds(), 10))
		w.Header().Set("Traceparent", formatTraceparent(trace))
	}
	fail := func(apiErr *ApiError) error {
		finishLog(apiErr.Status, &apiErr.Message)
		if apiErr.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(apiErr.RetryAfter))
		}
		gatewayHeaders()
		writeJSON(w, apiErr.Status, map[string]any{
			"error": map[string]any{"code": apiErr.Code, "message": apiErr.Message},
		})
		return nil
	}
	failErr := func(err error) error {
		var apiErr *ApiError
		if errors.As(err, &apiErr) {
			return fail(apiErr)
		}
		return fail(&ApiError{Status: 500, Code: "GATEWAY_ERROR",
			Message: "게이트웨이 내부 오류가 발생했습니다."})
	}

	if !validateEscapedPath(escapedRest) {
		return fail(&ApiError{Status: 400, Code: "PATH_INVALID",
			Message: "요청 경로가 올바르지 않습니다."})
	}
	ctx := r.Context()
	snapshot, err := a.Snapshot.Get(ctx)
	if err != nil {
		return failErr(err)
	}
	var route *RouteDoc
	for i := range snapshot.Routes {
		if snapshot.Routes[i].Slug == slug {
			route = &snapshot.Routes[i]
			break
		}
	}
	if route == nil {
		return fail(&ApiError{Status: 404, Code: "ROUTE_NOT_FOUND", Message: "라우트를 찾을 수 없습니다."})
	}
	log.RouteID = &route.ID
	if !route.Enabled {
		return fail(&ApiError{Status: 503, Code: "ROUTE_DISABLED", Message: "라우트가 비활성화되어 있습니다."})
	}
	method := strings.ToUpper(r.Method)
	if len(route.Methods) == 0 || !contains(route.Methods, method) {
		return fail(&ApiError{Status: 405, Code: "METHOD_NOT_ALLOWED", Message: "허용되지 않은 메서드입니다."})
	}
	if !isMultipartRequest(r) && r.ContentLength > a.Config.BodyLimitBytes {
		return fail(&ApiError{Status: 413, Code: "BODY_TOO_LARGE", Message: "본문 용량 제한을 초과했습니다."})
	}

	// API 키 인증
	var client *ClientDoc
	apiKey := extractAPIKey(r)
	if apiKey != "" {
		client = a.findClientByAPIKey(ctx, apiKey, snapshot.Clients)
	}
	if route.AuthRequired {
		if apiKey == "" {
			return fail(&ApiError{Status: 401, Code: "API_KEY_REQUIRED", Message: "API 키가 필요합니다."})
		}
		if client == nil || !client.Enabled {
			return fail(&ApiError{Status: 401, Code: "API_KEY_INVALID",
				Message: "API 키가 올바르지 않거나 클라이언트가 비활성화되었습니다."})
		}
		if len(client.AllowedRouteSlugs) > 0 && !contains(client.AllowedRouteSlugs, slug) {
			return fail(&ApiError{Status: 403, Code: "ROUTE_NOT_ALLOWED",
				Message: "이 클라이언트는 해당 라우트를 사용할 수 없습니다."})
		}
	}
	if client != nil {
		log.ClientID = &client.ID
		log.ClientAppID = &client.AppID
	}

	// 세션 검사(호출 시 만료 연장)
	if route.SessionRequired {
		sessionToken := r.Header.Get("X-Session-Token")
		if sessionToken == "" {
			return fail(&ApiError{Status: 401, Code: "SESSION_REQUIRED", Message: "세션 토큰이 필요합니다."})
		}
		stored, ok, kvErr := a.Kv.Get(ctx, "session:"+sessionToken)
		if kvErr != nil || !ok {
			return fail(&ApiError{Status: 401, Code: "SESSION_INVALID",
				Message: "세션이 만료되었거나 올바르지 않습니다."})
		}
		var session struct {
			ClientID string `json:"clientId"`
		}
		if err := json.Unmarshal([]byte(stored), &session); err != nil {
			return failErr(err)
		}
		if client == nil || session.ClientID != client.ID {
			return fail(&ApiError{Status: 401, Code: "SESSION_INVALID",
				Message: "세션이 클라이언트와 일치하지 않습니다."})
		}
		ttlMinutes := clampSettingNumber(snapshot.Settings, "session.ttlMinutes", 30, 1, 10080)
		_ = a.Kv.Set(ctx, "session:"+sessionToken, stored, ttlMinutes*60)
	}

	// 속도 제한(라우트별 + 클라이언트별)
	defaultLimit := clampSettingNumber(snapshot.Settings,
		"gateway.defaultRateLimitPerMinute", 600, 1, 1000000)
	routeLimit := float64(route.RateLimitPerMinute)
	if routeLimit <= 0 {
		routeLimit = defaultLimit
	}
	if err := a.checkRateLimit(ctx, "route:"+slug, routeLimit); err != nil {
		return failErr(err)
	}
	if client != nil {
		clientLimit := float64(client.RateLimitPerMinute)
		if clientLimit <= 0 {
			clientLimit = defaultLimit
		}
		if err := a.checkRateLimit(ctx, "client:"+client.ID, clientLimit); err != nil {
			return failErr(err)
		}
	}

	prepared, err := a.prepareBody(r, route, client, snapshot)
	if err != nil {
		return failErr(err)
	}
	log.TransferType = prepared.transferType
	log.Encrypted = prepared.encrypted
	log.EncryptionVersion = prepared.encryptionVersion

	wantEncryptedResponse := r.Header.Get("X-Sunset-Encrypt-Response") == "v2" &&
		prepared.encryptionVersion == "v2" && prepared.key != nil

	// 응답 캐시 조회(GET 200만 저장, 인증 라우트는 클라이언트별로 분리)
	query := ""
	if r.URL.ForceQuery || r.URL.RawQuery != "" {
		query = "?" + r.URL.RawQuery
	}
	cacheTTL := 0
	if route.CacheTTLSeconds != nil && *route.CacheTTLSeconds > 0 {
		cacheTTL = *route.CacheTTLSeconds
	}
	hasCredentialHeader := r.Header.Get("Authorization") != "" ||
		r.Header.Get("Cookie") != "" || r.Header.Get("X-Session-Token") != ""
	requestCacheControl := strings.ToLower(r.Header.Get("Cache-Control"))
	cacheable := method == "GET" && cacheTTL > 0 && !wantEncryptedResponse &&
		!hasCredentialHeader &&
		!strings.Contains(requestCacheControl, "no-cache") &&
		!strings.Contains(requestCacheControl, "no-store")
	cacheKey := ""
	if cacheable {
		cacheKey = slug + "|" + rest + query
		if client != nil {
			cacheKey += "|" + client.ID
		}
		if hit := a.ResponseCache.Get(cacheKey); hit != nil {
			a.Metrics.Inc("cache_requests", map[string]string{"result": "hit"}, 1)
			hitFlag := true
			log.CacheHit = &hitFlag
			finishLog(hit.StatusCode, nil)
			for name, value := range hit.Headers {
				w.Header().Set(name, value)
			}
			w.Header().Set("X-Sunset-Cache", "hit")
			gatewayHeaders()
			acceptGzip := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
			compress := route.CompressResponse == nil || *route.CompressResponse
			if compress && acceptGzip && len(hit.Body) >= 1024 &&
				textualContentRe.MatchString(hit.Headers["content-type"]) {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Set("Vary", "Accept-Encoding")
				w.WriteHeader(hit.StatusCode)
				gzipWriter := gzip.NewWriter(w)
				_, _ = gzipWriter.Write(hit.Body)
				_ = gzipWriter.Close()
				return nil
			}
			w.WriteHeader(hit.StatusCode)
			_, _ = w.Write(hit.Body)
			return nil
		}
		a.Metrics.Inc("cache_requests", map[string]string{"result": "miss"}, 1)
	}

	allowPrivate := settingBoolean(snapshot.Settings, "gateway.allowPrivateUpstream")
	threshold := settingNumber(snapshot.Settings, "gateway.circuitBreakerThreshold", 5)
	resetMs := settingNumber(snapshot.Settings, "gateway.circuitBreakerResetMs", 30000)
	upstreamRest := escapedRest
	if !route.StripPrefix {
		upstreamRest = "/" + slug + escapedRest
	}
	if !validateUpstreamPath(route.UpstreamPath) {
		return fail(&ApiError{Status: 502, Code: "UPSTREAM_INVALID",
			Message: "업스트림 경로가 올바르지 않습니다."})
	}
	upstreamPath := route.UpstreamPath + upstreamRest
	if upstreamPath == "" {
		upstreamPath = "/"
	}
	if !strings.HasPrefix(upstreamPath, "/") {
		upstreamPath = "/" + upstreamPath
	}
	headers := a.buildUpstreamHeaders(r, rc, route, client, prepared, trace)
	maxAttempts := 1
	if idempotentMethods[method] && prepared.replayable {
		maxAttempts = route.RetryCount + 1
		if maxAttempts < 1 {
			maxAttempts = 1
		}
	}
	wantsSSE := strings.Contains(r.Header.Get("Accept"), "text/event-stream")

	var upstream *http.Response
	var picked *upstreamCandidate
	var lastErr error
	timedOut := false
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		selection := a.selectUpstream(ctx, route, allowPrivate)
		if selection.candidate == nil {
			if selection.reason == "invalid" {
				message := selection.message
				if message == "" {
					message = "업스트림 URL이 올바르지 않습니다."
				}
				return fail(&ApiError{Status: 502, Code: "UPSTREAM_INVALID", Message: message})
			}
			code, message := "NO_HEALTHY_UPSTREAM", "사용 가능한 업스트림이 없습니다(헬스체크 실패)."
			if selection.reason == "circuit" {
				code, message = "CIRCUIT_OPEN", "업스트림 장애로 서킷 브레이커가 열려 있습니다."
			}
			return fail(&ApiError{Status: 503, Code: code, Message: message,
				RetryAfter: selection.retryAfter})
		}
		picked = selection.candidate
		log.UpstreamURL = &picked.upstream.URL
		log.Protocol = picked.base.Scheme
		target := picked.base.Scheme + "://" + picked.base.Host + upstreamPath + query

		reqCtx, cancel := context.WithCancel(withAllowPrivateUpstream(ctx, allowPrivate))
		var timer *time.Timer
		var headersDone atomic.Bool
		var attemptTimedOut atomic.Bool
		if !wantsSSE {
			timeout := time.Duration(maxInt(route.TimeoutMs, 100)) * time.Millisecond
			timer = time.AfterFunc(timeout, func() {
				if !headersDone.Load() {
					attemptTimedOut.Store(true)
					cancel()
				}
			})
		}
		upstreamReq, reqErr := http.NewRequestWithContext(reqCtx, method, target, prepared.bodyReader())
		if reqErr != nil {
			if timer != nil {
				timer.Stop()
			}
			cancel()
			lastErr = reqErr
			a.recordCircuitFailure(picked.key, threshold, resetMs)
			continue
		}
		upstreamReq.Header = headers.Clone()
		if prepared.contentLength >= 0 {
			upstreamReq.ContentLength = prepared.contentLength
		}
		resp, doErr := a.HTTPClient.Do(upstreamReq)
		headersDone.Store(true)
		if timer != nil {
			timer.Stop()
		}
		if doErr != nil {
			cancel()
			lastErr = doErr
			timedOut = attemptTimedOut.Load()
			upstream = nil
			if prepared.validationError != nil {
				return fail(prepared.validationError)
			}
			if errors.Is(doErr, errBodyTooLarge) {
				return fail(&ApiError{Status: 413, Code: "BODY_TOO_LARGE",
					Message: "본문 용량 제한을 초과했습니다."})
			}
			a.recordCircuitFailure(picked.key, threshold, resetMs)
			if attempt < maxAttempts {
				time.Sleep(time.Duration(100*attempt) * time.Millisecond)
			}
			continue
		}
		// 응답 본문 스트리밍이 끝나면 컨텍스트를 해제합니다.
		resp.Body = &cancelOnCloseReader{ReadCloser: resp.Body, cancel: cancel}
		retryable := resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504
		if retryable && attempt < maxAttempts {
			a.recordCircuitFailure(picked.key, threshold, resetMs)
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024*1024))
			resp.Body.Close()
			upstream = nil
			time.Sleep(time.Duration(100*attempt) * time.Millisecond)
			continue
		}
		upstream = resp
		break
	}

	if upstream == nil || picked == nil {
		_ = lastErr
		if timedOut {
			return fail(&ApiError{Status: 504, Code: "UPSTREAM_TIMEOUT",
				Message: "업스트림 응답 시간이 초과되었습니다."})
		}
		return fail(&ApiError{Status: 502, Code: "UPSTREAM_UNREACHABLE",
			Message: "업스트림에 연결할 수 없습니다."})
	}
	defer upstream.Body.Close()

	if upstream.StatusCode >= 500 {
		a.recordCircuitFailure(picked.key, threshold, resetMs)
	} else {
		a.recordCircuitSuccess(picked.key)
	}

	contentType := upstream.Header.Get("Content-Type")
	contentDisposition := upstream.Header.Get("Content-Disposition")
	isSSE := strings.Contains(contentType, "text/event-stream")
	isDownload := strings.Contains(contentDisposition, "attachment")
	if isDownload {
		log.TransferType = "download"
	}
	encryptResponse := wantEncryptedResponse && !isSSE && !isDownload && method != "HEAD"
	acceptGzip := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")
	compress := route.CompressResponse == nil || *route.CompressResponse
	gzipEligible := compress && acceptGzip && !encryptResponse && !isSSE && !isDownload &&
		textualContentRe.MatchString(contentType) &&
		upstream.StatusCode != 204 && upstream.StatusCode != 304
	cacheControl := upstream.Header.Get("Cache-Control")
	vary := strings.ToLower(upstream.Header.Get("Vary"))
	storeCache := cacheKey != "" && upstream.StatusCode == 200 && !isSSE && !isDownload &&
		len(upstream.Header.Values("Set-Cookie")) == 0 &&
		!strings.Contains(cacheControl, "no-store") &&
		!strings.Contains(cacheControl, "no-cache") &&
		!strings.Contains(cacheControl, "private") &&
		(vary == "" || vary == "accept-encoding")

	// 업스트림 gzip/deflate는 해제해 중계합니다(fetch의 자동 해제와 같은 결과).
	bodyReader := io.Reader(upstream.Body)
	decompressed := false
	unsupportedEncoding := false
	switch strings.ToLower(strings.TrimSpace(upstream.Header.Get("Content-Encoding"))) {
	case "gzip":
		if gzipReader, err := gzip.NewReader(upstream.Body); err == nil {
			bodyReader = gzipReader
			decompressed = true
			defer gzipReader.Close()
		}
	case "deflate":
		if zlibReader, err := zlib.NewReader(upstream.Body); err == nil {
			bodyReader = zlibReader
			decompressed = true
			defer zlibReader.Close()
		} else {
			bodyReader = flate.NewReader(upstream.Body)
			decompressed = true
		}
	case "", "identity":
	default:
		// br 등 표준 라이브러리로 해제할 수 없는 인코딩은 그대로 통과시킵니다.
		unsupportedEncoding = true
		gzipEligible = false
		storeCache = false
		encryptResponse = false
	}

	responseHeaders := map[string]string{}
	for name, values := range upstream.Header {
		lower := strings.ToLower(name)
		if hopByHopHeaders[lower] || strings.HasPrefix(lower, "x-sunset-") {
			continue
		}
		if lower == "content-encoding" && !unsupportedEncoding {
			continue
		}
		if lower == "content-length" && (encryptResponse || gzipEligible || decompressed) {
			continue
		}
		if encryptResponse && lower == "content-type" {
			continue
		}
		if lower == "set-cookie" {
			for _, value := range values {
				w.Header().Add(name, value)
			}
			continue
		}
		joined := strings.Join(values, ", ")
		if lower == "content-disposition" {
			joined = sanitizeContentDisposition(joined)
		}
		responseHeaders[lower] = joined
		w.Header().Set(name, joined)
	}
	// 캐시 저장용 헤더(content-length 제외)
	storedHeaders := map[string]string{}
	for name, value := range responseHeaders {
		if name != "content-length" {
			storedHeaders[name] = value
		}
	}

	var logError *string
	if upstream.StatusCode >= 400 {
		message := fmt.Sprintf("업스트림 상태 %d", upstream.StatusCode)
		logError = &message
	}
	finishLog(upstream.StatusCode, logError)
	if cacheable {
		w.Header().Set("X-Sunset-Cache", "miss")
	}
	gatewayHeaders()

	if method == "HEAD" || upstream.StatusCode == 204 || upstream.StatusCode == 304 {
		w.WriteHeader(upstream.StatusCode)
		return nil
	}

	// 암호화 응답·캐시 대상만 버퍼링하고, 나머지는 스트림으로 중계합니다.
	// 버퍼링 상한을 넘는 응답은 메모리에 올리지 않습니다(암호화는 거부, 캐시는 스트림 전환).
	if encryptResponse || storeCache {
		bufferLimit := int64(1024 * 1024) // 응답 캐시 항목 상한과 동일
		if encryptResponse {
			bufferLimit = a.bufferedLimit()
		}
		body, err := io.ReadAll(io.LimitReader(bodyReader, bufferLimit+1))
		if err == nil && int64(len(body)) > bufferLimit {
			if encryptResponse {
				w.Header().Del("Content-Type")
				return fail(&ApiError{Status: 502, Code: "UPSTREAM_RESPONSE_TOO_LARGE",
					Message: "암호화할 응답이 너무 큽니다."})
			}
			// 캐시 포기하고 읽은 앞부분부터 스트림으로 중계합니다.
			if gzipEligible {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Set("Vary", "Accept-Encoding")
				w.WriteHeader(upstream.StatusCode)
				gzipWriter := gzip.NewWriter(w)
				_, _ = gzipWriter.Write(body)
				_, _ = io.Copy(gzipWriter, bodyReader)
				_ = gzipWriter.Close()
				return nil
			}
			w.WriteHeader(upstream.StatusCode)
			_, _ = w.Write(body)
			_, _ = io.Copy(w, bodyReader)
			return nil
		}
		if err != nil {
			// 헤더를 아직 보내지 않았으므로 오류 응답으로 바꿉니다.
			w.Header().Del("Content-Type")
			return fail(&ApiError{Status: 502, Code: "UPSTREAM_UNREACHABLE",
				Message: "업스트림에 연결할 수 없습니다."})
		}
		if storeCache {
			a.ResponseCache.Set(cacheKey, &CachedResponse{
				StatusCode: upstream.StatusCode, Headers: storedHeaders, Body: body,
				ExpiresAt: time.Now().Add(time.Duration(cacheTTL) * time.Second),
			})
		}
		if encryptResponse {
			frame, err := encryptV2Frame(body, prepared.key, v2ResponseAad(slug, clientAppID(client)))
			if err != nil {
				return failErr(err)
			}
			w.Header().Set("Content-Type", v2ContentType)
			w.Header().Set("X-Sunset-Encrypted", "v2")
			w.WriteHeader(upstream.StatusCode)
			_, _ = w.Write(frame)
			return nil
		}
		if gzipEligible && len(body) >= 1024 {
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Vary", "Accept-Encoding")
			w.WriteHeader(upstream.StatusCode)
			gzipWriter := gzip.NewWriter(w)
			_, _ = gzipWriter.Write(body)
			_ = gzipWriter.Close()
			return nil
		}
		w.WriteHeader(upstream.StatusCode)
		_, _ = w.Write(body)
		return nil
	}

	if gzipEligible {
		declaredLength := upstream.ContentLength
		if decompressed {
			declaredLength = -1
		}
		if declaredLength == -1 || declaredLength >= 1024 {
			// 1KB 이상인지 먼저 확인한 뒤 gzip 스트림으로 중계합니다(전체 버퍼링 없음).
			head := make([]byte, 0, 1024)
			buffer := make([]byte, 1024)
			exhausted := false
			for len(head) < 1024 {
				n, err := bodyReader.Read(buffer[:1024-len(head)])
				head = append(head, buffer[:n]...)
				if err == io.EOF {
					exhausted = true
					break
				}
				if err != nil {
					break
				}
			}
			if exhausted && len(head) < 1024 {
				w.WriteHeader(upstream.StatusCode)
				_, _ = w.Write(head)
				return nil
			}
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Vary", "Accept-Encoding")
			w.WriteHeader(upstream.StatusCode)
			gzipWriter := gzip.NewWriter(w)
			_, _ = gzipWriter.Write(head)
			_, _ = io.Copy(gzipWriter, bodyReader)
			_ = gzipWriter.Close()
			return nil
		}
	}

	w.WriteHeader(upstream.StatusCode)
	if isSSE {
		flushCopy(w, bodyReader)
	} else {
		copyWithWriteDeadline(w, bodyReader)
	}
	return nil
}

type cancelOnCloseReader struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelOnCloseReader) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

// flushCopy는 SSE 이벤트가 도착하는 즉시 클라이언트로 흘려보냅니다.
func flushCopy(w http.ResponseWriter, reader io.Reader) {
	controller := http.NewResponseController(w)
	flusher, _ := w.(http.Flusher)
	buffer := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buffer)
		if n > 0 {
			_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Minute))
			if _, writeErr := w.Write(buffer[:n]); writeErr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}

var _ = strconv.Itoa

// copyWithWriteDeadline은 느리게 흘리는 업스트림/클라이언트가 연결을 무기한
// 붙잡지 않도록 청크마다 쓰기 데드라인을 갱신합니다.
func copyWithWriteDeadline(w http.ResponseWriter, reader io.Reader) {
	controller := http.NewResponseController(w)
	buffer := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buffer)
		if n > 0 {
			_ = controller.SetWriteDeadline(time.Now().Add(120 * time.Second))
			if _, writeErr := w.Write(buffer[:n]); writeErr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

// sanitizeContentDisposition은 다운로드 파일명의 경로 구분자를 제거합니다.
func sanitizeContentDisposition(value string) string {
	lower := strings.ToLower(value)
	index := strings.Index(lower, "filename=")
	if index < 0 {
		return value
	}
	head, rest := value[:index+len("filename=")], value[index+len("filename="):]
	if strings.HasPrefix(rest, "\"") {
		end := strings.Index(rest[1:], "\"")
		if end < 0 {
			return value
		}
		name := rest[1 : 1+end]
		name = strings.NewReplacer("/", "_", "\\", "_").Replace(name)
		return head + "\"" + name + "\"" + rest[1+end+1:]
	}
	name := rest
	suffix := ""
	if semi := strings.Index(rest, ";"); semi >= 0 {
		name, suffix = rest[:semi], rest[semi:]
	}
	name = strings.NewReplacer("/", "_", "\\", "_").Replace(strings.TrimSpace(name))
	return head + name + suffix
}
