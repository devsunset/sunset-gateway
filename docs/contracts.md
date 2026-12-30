# 모듈 간 계약 (개발 기준)

모든 모듈은 이 계약을 따릅니다. 계약을 바꿔야 하면 이 문서를 먼저 고치고 이유를 남깁니다.

## 환경 변수

| 이름 | 용도 | 기본값 |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 접속 문자열. 없으면 메모리 저장소 | 없음 |
| `REDIS_URL` | Redis 접속 문자열. 없으면 메모리 폴백 | 없음 |
| `JWT_SECRET` | 관리자 토큰 서명과 저장 키 암호화의 기준 비밀값 | 개발용 기본값(운영 필수 교체) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 최초 관리자 부트스트랩 | `admin` / 없음(없으면 생성 안 함, 셋업 스크립트가 생성) |
| `SEED_DEMO` | 샘플 라우트·데모 클라이언트 시드 여부 | `true` |
| `SAMPLE_SERVICE_URL` | 샘플 서비스 주소(시드 라우트 업스트림) | `http://localhost:8281` |
| `GATEWAY_PORT` / `CONSOLE_PORT` / `SAMPLE_PORT` | 각 앱 포트 | 8280 / 3200 / 8281 |
| `GATEWAY_INTERNAL_URL` | 콘솔 서버가 관리자 API를 찾을 주소 | `http://localhost:8280` |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | OpenAI 호환 AI 엔드포인트(선택) | 없음 |
| `UPLOAD_DIR` | 샘플 서비스 업로드 저장 경로 | `./data/uploads` |

## 관리자 API (게이트웨이 코어, `/api`)

인증: `POST /api/auth/login {username,password}` → `{token, user:{id,username,displayName,roles}, permissions:[], mustChangePassword}`.
이후 `Authorization: Bearer <token>`. `GET /api/auth/me`, `POST /api/auth/change-password {currentPassword,newPassword}`.

공통: 목록 응답 `{items,total,page,pageSize}`, 오류 응답 `{error:{code,message}}`, 검색 `?q=&page=&pageSize=&sort=&order=`와 자원별 필터.

| 자원 | 엔드포인트 | 권한 |
| --- | --- | --- |
| 대시보드 | `GET /api/dashboard/summary` | dashboard:view |
| 라우트 | `GET/POST /api/routes`, `GET/PUT/DELETE /api/routes/:id`, `POST /api/routes/:id/health-check`, `POST /api/routes/:id/toggle` | routes:view / routes:manage |
| 클라이언트 | `GET/POST /api/clients`, `GET/PUT/DELETE /api/clients/:id`, `POST /api/clients/:id/api-keys`, `DELETE /api/clients/:id/api-keys/:keyId`, `POST /api/clients/:id/encryption-key` | clients:view / clients:manage |
| 로그 | `GET /api/logs`, `GET /api/logs/:id` | logs:view |
| 모니터링 | `GET /api/monitoring/timeseries?hours=24`, `GET /api/monitoring/breakdowns?hours=24` | monitoring:view |
| 사용자 | `GET/POST /api/users`, `GET/PUT/DELETE /api/users/:id`, `POST /api/users/:id/reset-password` | users:view / users:manage |
| 역할·권한 | `GET/POST /api/roles`, `GET/PUT/DELETE /api/roles/:id`, `GET /api/permissions` | roles:view / roles:manage |
| 설정 | `GET /api/settings`, `PUT /api/settings {values:{key:value}}` | settings:view / settings:manage |
| AI | `GET /api/ai/status`, `POST /api/ai/analyze`, `GET /api/ai/suggestions`, `POST /api/ai/suggestions/:id/approve`, `POST /api/ai/suggestions/:id/reject` | ai:view / ai:manage |
| 감사 로그 | `GET /api/audit-logs` | logs:view |
| 헬스 | `GET /health`, `GET /ready` (인증 없음) | - |

라우트 필드: `id, slug, name, description, upstreamUrl, upstreamPath, methods[], authRequired, sessionRequired, requireEncryption, rateLimitPerMinute, timeoutMs, retryCount, stripPrefix, enabled, tags[], headers{}, healthPath, createdAt, updatedAt`.
클라이언트 필드: `id, name, appId, description, enabled, allowedRouteSlugs[], rateLimitPerMinute, apiKeys[{id,prefix,createdAt,lastUsedAt}], hasEncryptionKey, createdAt, updatedAt`.
API 키 발급 응답에서만 평문 `apiKey`를 한 번 반환합니다. 데모 클라이언트 키는 시드 시 고정 데모 키를 쓰고 문서에 명시합니다(로컬 데모 전용).

설정 키: `gateway.defaultRateLimitPerMinute`, `gateway.circuitBreakerThreshold`, `gateway.circuitBreakerResetMs`, `log.retentionDays`, `upload.maxBytes`, `upload.allowedExtensions`, `ai.enabled`, `session.ttlMinutes`. 설정 변경은 즉시 게이트웨이 동작에 반영돼야 합니다.

## 게이트웨이 호출 (`/gw`)

- `ANY /gw/:slug/*` → 라우트의 `upstreamUrl + upstreamPath + 나머지 경로`로 중계. 쿼리·헤더·본문(멀티파트 포함) 전달.
- 인증: `x-api-key: <key>` 또는 `Authorization: ApiKey <key>`. 라우트 `authRequired`면 필수, 클라이언트 허용 라우트 검사.
- 세션: `POST /gw/_session` (API 키 필요) → `{sessionToken, expiresAt}`. 라우트 `sessionRequired`면 `x-session-token` 검사, 호출 시 만료 연장.
- 본문 암호화: `x-sunset-encrypted: aes-256-gcm` 헤더와 `{iv,tag,data}`(base64) JSON 본문을 클라이언트 암호화 키로 복호화해 업스트림에 평문 JSON으로 전달. 라우트 `requireEncryption`면 평문 거부.
- 클라이언트 메타 헤더: `x-client-app`, `x-client-app-version`, `x-client-os`, `x-client-os-version`, `x-client-device`. 로그와 모니터링 집계에 사용.
- 응답 헤더: `x-sunset-request-id`, `x-sunset-route`, `x-sunset-duration-ms`. 속도 제한 초과는 429와 `retry-after`.
- 모든 호출은 요청 로그에 기록: 시각, 라우트, 클라이언트, 메서드, 경로, 상태, 소요 시간, 전송 방식(general/multipart/download), 암호화 여부, 클라이언트 메타, 오류.

## 샘플 서비스

- `GET /health`, `POST /auth/login {username,password}`(데모 계정), `POST /auth/logout`, `GET /echo`, `GET/POST /items`, `GET/PUT/DELETE /items/:id`, `POST /files` (멀티파트), `GET /files`, `GET /files/:id/download`.
- 응답은 JSON, 오류는 `{error:{code,message}}`. 데이터는 메모리+업로드 디렉터리. 재시작 시 초기화되는 데모임을 문서에 명시.

## 콘솔

- Next.js App Router. `/login`, `/`(대시보드), `/routes`, `/clients`, `/logs`, `/monitoring`, `/users`, `/roles`, `/settings`, `/ai`, `/playground`.
- 관리자 API는 Next rewrites로 `/api/*` → `GATEWAY_INTERNAL_URL/api/*`, 게이트웨이 호출은 `/gw/*` → `GATEWAY_INTERNAL_URL/gw/*`로 프록시해 브라우저는 같은 오리진만 봅니다.
- 권한 없는 메뉴는 숨기고, 직접 URL 접근 시 거부 화면을 보여줍니다. API도 같은 권한으로 막습니다.
- 스킨(다크/라이트/선셋), 언어(KO/EN) 전환. 모든 버튼에 아이콘, 커스텀 셀렉트, 검색·필터·정렬·페이징, 확인 모달, 토스트.
