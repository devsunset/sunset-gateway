// 관리자 인증: bcrypt 비밀번호 해시와 HS256 JWT.
// JWT는 표준 라이브러리(HMAC-SHA256)로 직접 구현해 Node판 jsonwebtoken과
// 같은 클레임(sub/username/iat/exp/iss/aud)을 주고받습니다.
package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

type PermissionDef struct {
	Code        string `json:"code"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Group       string `json:"group"`
}

var permissions = []PermissionDef{
	{"dashboard:view", "대시보드 조회", "대시보드 요약 조회", "대시보드"},
	{"routes:view", "라우트 조회", "라우트 목록·상세 조회", "라우트"},
	{"routes:manage", "라우트 관리", "라우트 생성·수정·삭제·헬스체크", "라우트"},
	{"clients:view", "클라이언트 조회", "클라이언트 목록·상세 조회", "클라이언트"},
	{"clients:manage", "클라이언트 관리", "클라이언트·API 키·암호화 키 관리", "클라이언트"},
	{"logs:view", "로그 조회", "요청 로그·감사 로그 조회", "로그"},
	{"monitoring:view", "모니터링 조회", "시계열·집계 모니터링 조회", "모니터링"},
	{"users:view", "사용자 조회", "관리자 사용자 조회", "사용자"},
	{"users:manage", "사용자 관리", "사용자 생성·수정·삭제·비밀번호 초기화", "사용자"},
	{"roles:view", "역할 조회", "역할·권한 조회", "역할"},
	{"roles:manage", "역할 관리", "역할 생성·수정·삭제", "역할"},
	{"settings:view", "설정 조회", "게이트웨이 설정 조회", "설정"},
	{"settings:manage", "설정 관리", "게이트웨이 설정 수정(즉시 반영)", "설정"},
	{"ai:view", "AI 조회", "AI 상태·제안 조회", "AI"},
	{"ai:manage", "AI 관리", "AI 분석 실행·제안 승인/거부", "AI"},
	{"playground:use", "플레이그라운드", "게이트웨이 호출 테스트", "플레이그라운드"},
}

func allPermissions() []string {
	out := make([]string, len(permissions))
	for i, p := range permissions {
		out[i] = p.Code
	}
	return out
}

func isPermissionCode(value string) bool {
	for _, p := range permissions {
		if p.Code == value {
			return true
		}
	}
	return false
}

type systemRoleDef struct {
	Name        string
	Description string
	Permissions []string
}

func systemRoles() []systemRoleDef {
	all := allPermissions()
	var operator, viewer []string
	for _, code := range all {
		if code != "users:manage" && code != "roles:manage" && code != "settings:manage" {
			operator = append(operator, code)
		}
		if strings.HasSuffix(code, ":view") || code == "playground:use" {
			viewer = append(viewer, code)
		}
	}
	return []systemRoleDef{
		{"SUPER_ADMIN", "전체 권한", all},
		{"OPERATOR", "실무 운영 권한(사용자·역할·설정 관리는 조회만)", operator},
		{"VIEWER", "조회 전용 + 플레이그라운드", viewer},
	}
}

// bcrypt는 72바이트까지만 사용합니다. Node판 bcryptjs와 같게 앞 72바이트로 맞춥니다.
func bcryptInput(password string) []byte {
	b := []byte(password)
	if len(b) > 72 {
		b = b[:72]
	}
	return b
}

// checkPasswordLength는 bcrypt가 72바이트 뒤를 무시해 서로 다른 비밀번호가
// 같아지는 것을 막습니다.
func checkPasswordLength(field, password string) error {
	if len(password) > 72 {
		return validationError(field, "비밀번호는 72바이트 이내여야 합니다")
	}
	return nil
}

func hashPassword(password string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword(bcryptInput(password), 12)
	return string(hash), err
}

// dummyPasswordHash: 존재하지 않는 사용자도 같은 bcrypt 비용을 치르게 합니다.
const dummyPasswordHash = "$2b$12$2JrdMZa.A0mufbTCvs9Sxu54dYKNuGNv/7b8w4YxMcAcM7cZpUrjO"

func verifyPassword(password, hash string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hash), bcryptInput(password)) == nil
}

type AuthUser struct {
	ID                 string
	Username           string
	DisplayName        string
	Roles              []string
	RoleIDs            []string
	Permissions        []string
	MustChangePassword bool
}

func resolveAuthUser(roles []RoleDoc, user *UserDoc) *AuthUser {
	authUser := &AuthUser{
		ID: user.ID, Username: user.Username, DisplayName: user.DisplayName,
		RoleIDs:            append([]string{}, user.RoleIDs...),
		MustChangePassword: user.MustChangePassword,
	}
	seen := map[string]bool{}
	for _, role := range roles {
		if !contains(user.RoleIDs, role.ID) {
			continue
		}
		authUser.Roles = append(authUser.Roles, role.Name)
		for _, permission := range role.Permissions {
			if !seen[permission] {
				seen[permission] = true
				authUser.Permissions = append(authUser.Permissions, permission)
			}
		}
	}
	if authUser.Roles == nil {
		authUser.Roles = []string{}
	}
	if authUser.Permissions == nil {
		authUser.Permissions = []string{}
	}
	return authUser
}

func publicUser(user *UserDoc, roles []RoleDoc) map[string]any {
	names := []string{}
	for _, role := range roles {
		if contains(user.RoleIDs, role.ID) {
			names = append(names, role.Name)
		}
	}
	roleIDs := user.RoleIDs
	if roleIDs == nil {
		roleIDs = []string{}
	}
	return map[string]any{
		"id": user.ID, "username": user.Username, "displayName": user.DisplayName,
		"roles": names, "roleIds": roleIDs, "enabled": user.Enabled,
		"mustChangePassword": user.MustChangePassword, "lastLoginAt": user.LastLoginAt,
		"createdAt": user.CreatedAt, "updatedAt": user.UpdatedAt,
	}
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// --- JWT HS256 ---

var jwtDurationRe = regexp.MustCompile(`^(-?\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|y|yr|yrs|year|years)?$`)

// parseJWTExpiresIn은 jsonwebtoken/ms 패키지와 같은 해석을 합니다.
// 단위 없는 숫자는 밀리초로 해석됩니다(예: "120" → 0.12초).
func parseJWTExpiresIn(value string) time.Duration {
	m := jwtDurationRe.FindStringSubmatch(strings.TrimSpace(strings.ToLower(value)))
	if m == nil {
		return 8 * time.Hour
	}
	amount, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 8 * time.Hour
	}
	unit := m[2]
	var millis float64
	switch unit {
	case "", "ms":
		millis = amount
	case "s", "sec", "secs", "second", "seconds":
		millis = amount * 1000
	case "m", "min", "mins", "minute", "minutes":
		millis = amount * 60 * 1000
	case "h", "hr", "hrs", "hour", "hours":
		millis = amount * 60 * 60 * 1000
	case "d", "day", "days":
		millis = amount * 24 * 60 * 60 * 1000
	case "w", "week", "weeks":
		millis = amount * 7 * 24 * 60 * 60 * 1000
	case "y", "yr", "yrs", "year", "years":
		millis = amount * 365.25 * 24 * 60 * 60 * 1000
	}
	return time.Duration(millis) * time.Millisecond
}

func signToken(cfg Config, user *UserDoc) (string, error) {
	now := time.Now().Unix()
	header := map[string]any{"alg": "HS256", "typ": "JWT"}
	claims := map[string]any{
		"sub": user.ID, "username": user.Username, "tv": user.TokenVersion,
		"iat": now, "exp": now + int64(parseJWTExpiresIn(cfg.JWTExpiresIn).Seconds()),
		"iss": cfg.JWTIssuer, "aud": cfg.JWTAudience,
	}
	headerJSON, err := marshalNoEscape(header)
	if err != nil {
		return "", err
	}
	claimsJSON, err := marshalNoEscape(claims)
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)
	mac := hmac.New(sha256.New, []byte(cfg.JWTSecret))
	mac.Write([]byte(signingInput))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return signingInput + "." + signature, nil
}

type jwtClaims struct {
	Subject      string
	Username     string
	TokenVersion int
}

// rejectDuplicateJSONKeys는 중복 키가 있는 JSON 객체를 거부합니다.
// 파서마다 먼저/나중 값을 취하는 차이가 인증 우회로 이어지지 않게 합니다.
func rejectDuplicateJSONKeys(raw []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	var walk func() error
	walk = func() error {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		delim, isDelim := token.(json.Delim)
		if !isDelim {
			return nil
		}
		switch delim {
		case '{':
			seen := map[string]bool{}
			for decoder.More() {
				keyToken, err := decoder.Token()
				if err != nil {
					return err
				}
				key, _ := keyToken.(string)
				if seen[key] {
					return errors.New("중복된 JSON 키")
				}
				seen[key] = true
				if err := walk(); err != nil {
					return err
				}
			}
			_, err := decoder.Token()
			return err
		case '[':
			for decoder.More() {
				if err := walk(); err != nil {
					return err
				}
			}
			_, err := decoder.Token()
			return err
		}
		return nil
	}
	return walk()
}

func verifyToken(cfg Config, token string) (*jwtClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("토큰 형식 오류")
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, err
	}
	if err := rejectDuplicateJSONKeys(headerRaw); err != nil {
		return nil, err
	}
	var header struct {
		Alg string `json:"alg"`
		Typ string `json:"typ"`
	}
	if err := json.Unmarshal(headerRaw, &header); err != nil || header.Alg != "HS256" ||
		(header.Typ != "" && header.Typ != "JWT") {
		return nil, errors.New("지원하지 않는 서명 알고리즘")
	}
	mac := hmac.New(sha256.New, []byte(cfg.JWTSecret))
	mac.Write([]byte(parts[0] + "." + parts[1]))
	expected := mac.Sum(nil)
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(signature, expected) {
		return nil, errors.New("서명 불일치")
	}
	claimsRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	if err := rejectDuplicateJSONKeys(claimsRaw); err != nil {
		return nil, err
	}
	var claims struct {
		Sub      string          `json:"sub"`
		Username string          `json:"username"`
		Iss      string          `json:"iss"`
		Aud      json.RawMessage `json:"aud"`
		Exp      *int64          `json:"exp"`
		Nbf      *int64          `json:"nbf"`
		Iat      *int64          `json:"iat"`
		Tv       int             `json:"tv"`
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		return nil, err
	}
	if claims.Sub == "" || claims.Exp == nil || claims.Iat == nil {
		return nil, errors.New("필수 클레임 누락")
	}
	if claims.Iss != cfg.JWTIssuer {
		return nil, errors.New("발급자 불일치")
	}
	if !audienceMatches(claims.Aud, cfg.JWTAudience) {
		return nil, errors.New("대상 불일치")
	}
	now := time.Now().Unix()
	if now >= *claims.Exp {
		return nil, errors.New("토큰 만료")
	}
	if *claims.Iat > now+60 || *claims.Exp <= *claims.Iat ||
		*claims.Exp-*claims.Iat > 30*24*60*60 {
		return nil, errors.New("토큰 유효 기간이 올바르지 않음")
	}
	if claims.Nbf != nil && now < *claims.Nbf {
		return nil, errors.New("토큰 아직 유효하지 않음")
	}
	return &jwtClaims{
		Subject: claims.Sub, Username: claims.Username, TokenVersion: claims.Tv,
	}, nil
}

func audienceMatches(raw json.RawMessage, audience string) bool {
	if len(raw) == 0 {
		return false
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		return single == audience
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		return contains(list, audience)
	}
	return false
}

func extractToken(r *http.Request) string {
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if cookie, err := r.Cookie("sunset_token"); err == nil {
		return cookie.Value
	}
	return ""
}

var errUnauthorized = func(message, code string) *ApiError {
	if message == "" {
		message = "인증이 필요합니다."
	}
	if code == "" {
		code = "UNAUTHORIZED"
	}
	return &ApiError{Status: 401, Code: code, Message: message}
}

func forbiddenError(message, code string) *ApiError {
	if message == "" {
		message = "권한이 없습니다."
	}
	if code == "" {
		code = "FORBIDDEN"
	}
	return &ApiError{Status: 403, Code: code, Message: message}
}

func badRequestError(message, code string) *ApiError {
	if code == "" {
		code = "BAD_REQUEST"
	}
	return &ApiError{Status: 400, Code: code, Message: message}
}

func notFoundError(message string) *ApiError {
	if message == "" {
		message = "찾을 수 없습니다."
	}
	return &ApiError{Status: 404, Code: "NOT_FOUND", Message: message}
}

func conflictError(message string) *ApiError {
	return &ApiError{Status: 409, Code: "CONFLICT", Message: message}
}

func validationError(field, message string) *ApiError {
	return badRequestError(
		fmt.Sprintf("입력값이 올바르지 않습니다: %s %s", field, message),
		"VALIDATION_ERROR",
	)
}
