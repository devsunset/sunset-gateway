# 모듈 간 계약 (개발 기준)

모든 모듈은 이 계약을 따릅니다.
계약을 바꿔야 하면 이 문서를 먼저 고치고 이유를 남깁니다.

방향: 암호화 경량화입니다.
기본 보호는 TLS이고, 본문 암호화는 라우트별 선택 옵션입니다.
근거 수치는 [performance.md](performance.md),
위협 모델은 [security.md](security.md)를 참고하십시오.

## 환경 변수

| 이름 | 용도 | 기본값 |
| --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 접속 문자열. 없으면 메모리 저장소 | 없음 |
| `REDIS_URL` | Redis 접속 문자열. 없으면 메모리 폴백 | 없음 |
| `JWT_SECRET` | 관리자 토큰 서명과 저장 키 암호화의 기준 비밀값 | 개발용 기본값(운영 필수 교체) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 최초 관리자 부트스트랩 | `admin` / 없음(없으면 생성 안 함, 셋업 스크립트가 생성) |
| `SEED_DEMO` | 샘플 라우트·데모 클라이언트 시드 여부. `true`를 명시할 때만 시드(full-setup `.env`는 켜 둠) | `false` |
| `SAMPLE_SERVICE_URL` | 샘플 서비스 주소(시드 라우트 업스트림) | `http://localhost:8281` |
| `GATEWAY_PORT` / `CONSOLE_PORT` / `CLIENT_TEST_PORT` / `SAMPLE_PORT` | 각 앱 포트(호스트 기준, compose 내부 포트는 고정) | 8280 / 3200 / 3201 / 8281 |
| `NGINX_HOST_PORT` / `POSTGRES_HOST_PORT` / `REDIS_HOST_PORT` | compose 호스트 포트 | 8088 / 55432 / 56379 |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | compose·Quadlet PostgreSQL 초기 계정 | `sunset_gateway` / `sunset` / 없음(셋업 스크립트가 생성) |
| `HOST` / `PORT` | 게이트웨이 바인딩 주소 / `GATEWAY_PORT` 없을 때의 포트 | `0.0.0.0` / 8280 |
| `JWT_EXPIRES_IN` / `JWT_ISSUER` / `JWT_AUDIENCE` | 관리자 토큰 수명·발급자·대상 | `8h` / `sunset-gateway` / `sunset-gateway-console` |
| `METRICS_TOKEN` | `/metrics` Bearer 토큰. 비우면 루프백에서만 허용 | 없음 |
| `LOG_LEVEL` | 게이트웨이 로그 수준 | `info` |
| `GATEWAY_INTERNAL_URL` | 콘솔·클라이언트 테스트 서버가 게이트웨이를 찾을 주소 | `http://localhost:8280` |
| `NEXT_PUBLIC_GATEWAY_URL` / `NEXT_PUBLIC_CONSOLE_URL` / `NEXT_PUBLIC_CLIENT_TEST_URL` | 브라우저에 표시되는 주소(빌드 시점에 번들에 들어감) | `http://localhost:8280` / `http://localhost:3200` / `http://localhost:3201` |
| `CORS_ORIGINS` | 관리자 API·게이트웨이 CORS 허용 오리진(쉼표 구분). 비우면 CORS 헤더를 붙이지 않음 | 없음 |
| `TRUST_PROXY` | `true`, 홉 수, 신뢰 IP/CIDR 목록 중 하나. `X-Forwarded-For`/`X-Forwarded-Proto` 신뢰 범위이며 신뢰할 수 있는 프록시(nginx/Ingress) 뒤에서만 켤 것. compose·Quadlet 기본값은 `false`(게이트웨이 포트 직접 공개), Kubernetes·Helm은 `true`(Ingress 뒤 전제) | `false` |
| `BODY_LIMIT_BYTES` | 게이트웨이·관리자 API 요청 본문 상한(byte). 멀티파트는 `upload.maxBytes`, 앞단 nginx `client_max_body_size`도 함께 적용돼 가장 작은 값이 실제 한계 | 코드 기본값 10485760(10MiB), 배포 예제는 104857600(100MiB) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OpenTelemetry OTLP 트레이싱 수집 엔드포인트. 비우면 트레이싱 끔 | 없음 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | OpenAI 호환 AI 엔드포인트(선택) | 없음 |
| `UPLOAD_DIR` | 샘플 서비스 업로드 저장 경로 | `./data/uploads` |
| `UPLOAD_MAX_BYTES` | 샘플 서비스 파일 1개당 최대 크기(byte) | 10485760(10MiB) |

## 관리자 API (게이트웨이 코어, `/api`)

인증: `POST /api/auth/login {username,password}` →
`{token, user:{id,username,displayName,roles}, permissions:[], mustChangePassword}`.
이후 `Authorization: Bearer <token>`.
`GET /api/auth/me`, `POST /api/auth/change-password {currentPassword,newPassword}`,
`POST /api/auth/logout`.

공통: 목록 응답 `{items,total,page,pageSize}`,
오류 응답 `{error:{code,message}}`,
검색 `?q=&page=&pageSize=&sort=&order=`와 자원별 필터.

| 자원 | 엔드포인트 | 권한 |
| --- | --- | --- |
| 대시보드 | `GET /api/dashboard/summary` | dashboard:view |
| 라우트 | `GET/POST /api/routes`, `GET/PUT/DELETE /api/routes/:id`, `POST /api/routes/:id/health-check`, `POST /api/routes/:id/toggle` | routes:view / routes:manage |
| 클라이언트 | `GET/POST /api/clients`, `GET/PUT/DELETE /api/clients/:id`, `POST /api/clients/:id/api-keys`, `DELETE /api/clients/:id/api-keys/:keyId`, `POST /api/clients/:id/encryption-key` | clients:view / clients:manage |
| 로그 | `GET /api/logs`, `GET /api/logs/:id`, `GET /api/logs/export?format=json\|csv` | logs:view |
| 모니터링 | `GET /api/monitoring/timeseries?hours=24`, `GET /api/monitoring/breakdowns?hours=24` | monitoring:view |
| 사용자 | `GET/POST /api/users`, `GET/PUT/DELETE /api/users/:id`, `POST /api/users/:id/reset-password` | users:view / users:manage |
| 역할·권한 | `GET/POST /api/roles`, `GET/PUT/DELETE /api/roles/:id`, `GET /api/permissions` | roles:view / roles:manage |
| 설정 | `GET /api/settings`, `PUT /api/settings {values:{key:value}}` | settings:view / settings:manage |
| 설정 백업/복원 | `GET /api/admin/export`, `POST /api/admin/import` | settings:view / settings:manage |
| AI | `GET /api/ai/status`, `POST /api/ai/analyze`, `GET /api/ai/suggestions`, `POST /api/ai/suggestions/:id/approve`, `POST /api/ai/suggestions/:id/reject` | ai:view / ai:manage |
| 감사 로그 | `GET /api/audit-logs` | logs:view |
| 헬스 | `GET /health`, `GET /ready` (인증 없음) | - |
| 메트릭 | `GET /metrics` | `METRICS_TOKEN` 또는 루프백 |

### 라우트 필드

`id, slug, name, description, upstreamUrl, upstreamPath, upstreams[],
methods[], authRequired, sessionRequired, encryptionMode,
requireEncryption(호환), rateLimitPerMinute, timeoutMs, retryCount,
stripPrefix, enabled, tags[], headers{}, healthPath,
cacheTtlSeconds, compressResponse, lastHealthStatus, lastHealthAt,
createdAt, updatedAt`

- `upstreams[]`: `{url, weight, enabled}` 목록입니다.
  여러 개면 가중 로드밸런싱으로 나눠 보내고,
  실패한 업스트림은 서킷 브레이커와 헬스 체크로 제외합니다.
  비어 있으면 기존 `upstreamUrl` 하나를 씁니다(호환).
  응답·로그에는 실제 처리한 업스트림이 남아야 합니다.
- `encryptionMode`: `off`(기본) / `optional` / `required`.
  - `off`: 평문만 받습니다. 암호화 헤더가 오면 거부합니다.
  - `optional`: 평문과 암호문(v2 우선, v1 호환)을 모두 받습니다.
  - `required`: 암호문만 받습니다. 평문은 403으로 거부합니다.
  - 기존 `requireEncryption: true`는 `required`와 같게 취급합니다(호환).
    새 코드는 `encryptionMode`를 쓰고, 응답에는 둘 다 실어
    옛 클라이언트가 깨지지 않게 합니다.
- `cacheTtlSeconds`: GET 응답 캐시입니다.
  인증·세션·암호화가 걸린 응답과 `Cache-Control: no-store` 응답은
  캐시하지 않습니다. 캐시 키는 라우트·경로·쿼리를 포함하고,
  클라이언트별로 달라지는 응답은 캐시 대상에서 제외합니다.
  캐시 적중은 응답 헤더 `x-sunset-cache: hit|miss`로 알립니다.

### 클라이언트 필드

`id, name, appId, description, enabled, allowedRouteSlugs[],
rateLimitPerMinute, apiKeys[{id,prefix,createdAt,lastUsedAt}],
hasEncryptionKey, createdAt, updatedAt`

API 키 발급 응답에서만 평문 `apiKey`를 한 번 반환합니다.
암호화 키 발급(`POST /api/clients/:id/encryption-key`) 응답에서만
평문 `encryptionKey`(base64 32바이트)를 한 번 반환합니다.
데모 클라이언트 키는 시드 시 고정 데모 키를 쓰고 문서에 명시합니다
(로컬 데모 전용).

### 로그 내보내기

`GET /api/logs/export?format=json|csv`는 목록 조회와 같은 필터
(`q`, 라우트·상태·기간)를 받아 파일로 내려줍니다.
본문 평문과 비밀값은 내보내지 않습니다. 내보내기 자체는 감사 로그에 남깁니다.

### 설정 백업/복원

- `GET /api/admin/export`: 설정값과 라우트·클라이언트·역할 등
  운영 설정을 JSON 하나로 내보냅니다.
  API 키 평문, 암호화 키 평문, 비밀번호 해시는 포함하지 않습니다.
  그래서 복원한 환경에서는 키를 다시 발급해야 합니다.
- `POST /api/admin/import`: 백업 JSON을 받아 적용합니다.
  적용 전 형식을 검증하고, 실패하면 아무것도 바꾸지 않습니다(원자적 적용).
  복원 실행은 감사 로그에 남기고, 변경은 즉시 게이트웨이 동작에 반영됩니다.
- 데이터베이스 전체 백업(pg_dump)과 비밀값 백업은 별개입니다.
  절차는 [deployment.md](deployment.md)를 참고하십시오.

설정 키: `gateway.defaultRateLimitPerMinute`,
`gateway.circuitBreakerThreshold`, `gateway.circuitBreakerResetMs`,
`gateway.allowPrivateUpstream`, `log.retentionDays`, `upload.maxBytes`,
`upload.allowedExtensions`, `ai.enabled`, `session.ttlMinutes`.
설정 변경은 즉시 게이트웨이 동작에 반영돼야 합니다.

## 게이트웨이 호출 (`/gw`)

- `ANY /gw/:slug/*` → 선택된 업스트림의
  `url + upstreamPath + 나머지 경로`로 중계합니다.
  쿼리·헤더·본문(멀티파트 포함)을 전달합니다.
- 인증: `x-api-key: <key>` 또는 `Authorization: ApiKey <key>`.
  라우트 `authRequired`면 필수이고, 클라이언트 허용 라우트를 검사합니다.
- 세션: `POST /gw/_session` (API 키 필요) → `{sessionToken, expiresAt}`.
  라우트 `sessionRequired`면 `x-session-token`을 검사하고,
  호출 시 만료를 연장합니다.
- 스트리밍: SSE(`text/event-stream`)와 WebSocket 업그레이드를 중계합니다.
  SSE는 버퍼링 없이 흘려보내고, WebSocket은 업그레이드 핸드셰이크와
  양방향 프레임을 그대로 전달합니다. 스트리밍 응답은 캐시·gzip 대상이 아닙니다.
- 응답 gzip: 클라이언트가 `Accept-Encoding: gzip`을 보내고 응답이
  압축 가능한 형식이면 게이트웨이가 gzip으로 압축합니다.
  이미 압축된 응답과 스트리밍·암호화 응답은 다시 압축하지 않습니다.
- 클라이언트 메타 헤더: `x-client-app`, `x-client-app-version`,
  `x-client-os`, `x-client-os-version`, `x-client-device`.
  로그와 모니터링 집계에 사용합니다.
- 응답 헤더: `x-sunset-request-id`, `x-sunset-route`,
  `x-sunset-duration-ms`, 캐시 시 `x-sunset-cache`.
  속도 제한 초과는 429와 `retry-after`를 반환합니다.
- 모든 호출은 요청 로그에 기록합니다: 시각, 라우트, 클라이언트, 메서드,
  경로, 상태, 소요 시간, 전송 방식(general/multipart/download/stream),
  암호화 여부와 형식(v1/v2), 처리한 업스트림, 캐시 적중 여부,
  클라이언트 메타, 오류. 본문 평문은 기록하지 않습니다.

### 본문 암호화 v2 (권장)

- 요청 헤더: `x-sunset-encrypted: v2`,
  `Content-Type: application/vnd.sunset.encrypted`
- 본문 프레임: `[0x02][nonce 12바이트][ciphertext + GCM tag 16바이트]`
  (AES-256-GCM, 클라이언트 암호화 키)
- AAD(UTF-8): `sunset-gateway/v2|<slug>|<clientAppId>`
  다른 라우트·클라이언트로 암호문을 재생하면 복호화가 실패합니다.
- 응답 암호화: 요청에 `x-sunset-encrypt-response: v2`를 붙이면
  응답 본문도 v2 프레임으로 암호화하고
  응답 헤더 `x-sunset-encrypted: v2`를 붙입니다.
  응답 AAD는 `sunset-gateway/v2-response|<slug>|<clientAppId>`입니다.
  암호화 요청을 보낸 경우 응답 암호화를 기본으로 켜는 것도 허용합니다.
- compress-then-encrypt: 평문을 gzip으로 압축한 뒤 암호화하고
  `x-sunset-content-encoding: gzip` 헤더를 붙입니다.
  게이트웨이는 복호화 후 압축을 풀어 업스트림에 전달합니다.
  응답도 같은 방식으로 알립니다. 작은 본문에는 쓰지 않습니다
  ([performance.md](performance.md) 참고).
- 키 캐시: 게이트웨이는 복호화한 클라이언트 키를 메모리에 캐시해
  요청마다 저장 키 복호화를 반복하지 않습니다.
  키 교체·폐기·클라이언트 비활성화 시 캐시를 무효화합니다.

### 필드 암호화

본문 전체가 아니라 민감한 필드만 암호화할 때 씁니다.
JSON 값 자리에 아래 객체를 넣습니다.

```json
{ "$enc": "<v2 프레임의 base64url>" }
```

- AAD는 요청 v2와 같은 `sunset-gateway/v2|<slug>|<clientAppId>`입니다.
  암호화할 필드 경로는 `x-sunset-encrypted-fields: user.ssn,items[0].token` 헤더로 알립니다.
- 게이트웨이는 업스트림 전달 전에 복호화해 원래 JSON 값으로 되돌립니다.
  복호화 실패는 400으로 거부하고, 어느 필드인지는 오류에 노출하지 않습니다.
- 필드 암호화는 `encryptionMode`가 `optional`인 라우트에서 처리합니다.
  `off` 라우트에서는 암호화 헤더와 함께 400으로 거부하고,
  `required` 라우트에서는 본문 전체 암호화가 필요합니다.

### 본문 암호화 v1 (호환 유지, deprecated)

- 요청 헤더: `x-sunset-encrypted: aes-256-gcm`
- 본문 JSON: `{iv, tag, data}` (각 base64)
- AAD가 없고 크기가 약 33% 늘어납니다. 새 클라이언트는 v2를 쓰십시오.
  v1 지원 종료 시점은 별도로 공지합니다.

## 트레이싱

`OTEL_EXPORTER_OTLP_ENDPOINT`가 있으면 게이트웨이 호출과 관리자 API를
OpenTelemetry 트레이스로 내보냅니다(OTLP).
스팬에는 라우트 슬러그, 메서드, 상태 코드, 업스트림, 캐시 적중 여부를
속성으로 넣고, API 키·세션 토큰·본문은 넣지 않습니다.
들어오는 `traceparent` 헤더가 있으면 이어받고, 업스트림에도 전달합니다.

## 샘플 서비스

- `GET /`, `GET /health`, `POST /auth/login {username,password}`(데모 계정),
  `POST /auth/logout`, `GET /auth/me`, `GET/POST /echo`, `GET /events`(SSE),
  `GET/POST /items`, `GET/PUT/DELETE /items/:id`, `POST /files` (멀티파트),
  `GET /files`, `GET /files/:id`, `GET /files/:id/download`,
  `DELETE /files/:id`.
- 응답은 JSON, 오류는 `{error:{code,message}}`.
  데이터는 메모리와 업로드 디렉터리뿐입니다.
  재시작 시 초기화되는 데모임을 문서에 명시합니다.

## 콘솔

- Next.js App Router. `/login`, `/`(대시보드), `/routes`, `/clients`,
  `/logs`(요청 로그), `/monitoring`, `/playground`, `/users`, `/roles`,
  `/ai`, `/settings`. 클라이언트 테스트는 외부 링크(기본 3201)입니다.
- 관리자 API는 Next rewrites로 `/api/*` →
  `GATEWAY_INTERNAL_URL/api/*`, 게이트웨이 호출은 `/gw/*` →
  `GATEWAY_INTERNAL_URL/gw/*`로 프록시해 브라우저는 같은 오리진만 봅니다.
- 권한 없는 메뉴는 숨기고, 직접 URL 접근 시 거부 화면을 보여줍니다.
  API도 같은 권한으로 막습니다.
- 스킨(다크/라이트/선셋), 언어(KO/EN) 전환. 모든 버튼에 아이콘,
  커스텀 셀렉트, 검색·필터·정렬·페이징, 확인 모달, 토스트.
- 라우트 편집 화면은 `encryptionMode`(끄기/선택/필수)와
  업스트림 다중 등록·가중치, GET 캐시를 설정할 수 있어야 하고,
  기본값은 암호화 끄기입니다. 설정 화면에는 백업 내보내기·복원이,
  로그 화면에는 내보내기가 있어야 합니다.
