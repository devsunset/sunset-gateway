# SUNSET GATEWAY 코어 (`@sunset/gateway`)

Fastify 5 + TypeScript 게이트웨이 코어와 관리자 API입니다. 계약은 `docs/contracts.md`를 따릅니다.

## 실행

```bash
npm run dev     # tsx watch (개발)
npm run build   # tsc → dist
npm start       # node dist/index.js
npm test        # vitest 통합 테스트
npm run typecheck
npm run lint    # oxlint (typescript-eslint이 TypeScript 7을 아직 지원하지 않아 대체)
```

기본 포트는 `GATEWAY_PORT`(기본 8280)입니다. 종료 신호(SIGTERM/SIGINT)를 받으면 새 연결을
받지 않고 진행 중 요청을 마친 뒤 종료합니다(30초 초과 시 강제 종료, WebSocket 터널은 종료 단계에서 닫힘).

## 환경 변수(코어 관련)

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `CORS_ORIGINS` | (없음) | 쉼표 구분 허용 오리진. 기본은 어떤 오리진도 반사하지 않으므로 콘솔 오리진을 명시해야 합니다 |
| `TRUST_PROXY` | `false` | `true`/`false`/홉 수/신뢰 IP 목록. nginx 뒤에서는 실제 클라이언트 IP를 위해 설정하십시오 |
| `BODY_LIMIT_BYTES` | `10485760` (10MB) | 일반 본문 상한. 멀티파트는 설정 `upload.maxBytes`로 별도 검사합니다 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (없음) | 설정 시 OTLP/HTTP JSON으로 스팬을 배치 전송합니다(`/v1/traces` 자동 부착) |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `sunset-gateway` / `sunset-gateway-console` | 관리자 JWT 발급·검증 클레임 |
| `METRICS_TOKEN` | (없음) | 없으면 `/metrics`는 루프백 전용입니다 |

## 저장소와 폴백

- `DATABASE_URL`이 있으면 PostgreSQL(JSONB `documents` + 전용 `request_logs` 테이블, 시작 시 스키마 자동 생성),
  없거나 연결에 실패하면 메모리 저장소로 폴백합니다.
- `REDIS_URL`이 있으면 Redis(속도 제한·세션·로그인 잠금·서킷/메트릭 공유), 없거나 실패하면 메모리 폴백입니다.
- 폴백 상태는 `GET /ready`(status: degraded, warnings)와 대시보드 `system`, `/metrics`의
  `sunset_gateway_dependency_fallback`에 정직하게 노출됩니다. 구성한 의존성이 폴백 상태면 `/ready`는
  503을 반환하고, 구성 자체가 없는 개발 모드는 degraded로 알리되 트래픽을 받습니다.
  메모리 폴백은 재시작 시 데이터가 사라지고 속도 제한·세션이 단일 인스턴스 기준으로 동작합니다.

## 보안 정책

- 관리자 비밀번호는 bcrypt, API 키는 SHA-256 해시+prefix만 저장하고 평문은 발급 응답에서 한 번만 반환합니다.
- 클라이언트 본문 암호화 키(AES-256-GCM 32바이트)는 `JWT_SECRET` 파생 키로 암호화해 저장합니다.
- 최초 관리자는 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 환경 변수로만 생성되며 첫 로그인 비밀번호 변경이 강제됩니다.
  기본 비밀번호는 소스에 없습니다.
- 데모 시드(`SEED_DEMO!=false`)의 고정 키 `sg_demo_local_only_change_me`와 데모 암호화 키
  (ASCII `0123456789abcdef0123456789abcdef`의 base64)는 **로컬 데모 전용**입니다. 운영에서는 `SEED_DEMO=false`로 끄십시오.
- SSRF: 업스트림 URL은 http/https만 허용하고 자격 증명 포함 URL을 거부합니다. 사설 IP 차단은
  설정 `gateway.allowPrivateUpstream=false`일 때 DNS 해석 결과까지 검사해 적용됩니다
  (기본 허용: 내부 서비스 중계가 본래 용도). 검사와 연결 사이의 DNS rebinding(TOCTOU)까지는
  막지 못하므로, 차단이 필요한 환경에서는 네트워크 정책과 병행하십시오.
- 라우트 커스텀 헤더로 hop-by-hop/host/authorization/x-api-key 등 금지 헤더를 설정할 수 없습니다.
- 관리자 JWT는 iss/aud/exp와 HS256을 검증합니다. 로그인 실패는 계정+IP 기준 5분 5회면 잠깁니다
  (`LOGIN_LOCKED`). 감사 로그는 prevHash/hash 해시 체인으로 연결됩니다(다중 인스턴스에서는
  인스턴스별 체인이 갈라질 수 있습니다). 비밀값은 로그에 남기지 않습니다.

## 메트릭과 요청 추적

- `GET /metrics`: Prometheus 텍스트 형식. `METRICS_TOKEN`이 설정되면 `Authorization: Bearer <token>` 또는
  `x-metrics-token` 인증이 필요하고, 설정되지 않으면 루프백(내부)에서만 접근할 수 있습니다.
  요청 수·소요 시간 외에 캐시 hit/miss(`sunset_gateway_cache_requests_total`), 로그 드롭
  (`sunset_gateway_log_dropped_total`), 암호화 버전(`sunset_gateway_encryption_requests_total{version}`),
  로그 큐·캐시 항목 수 게이지를 제공합니다.
- 요청 추적 ID: 클라이언트의 `x-request-id`(영숫자·`._-`, 8~128자)를 수용하고 없으면 생성합니다.
  모든 응답에 `x-request-id`, 게이트웨이 응답에 `x-sunset-request-id`/`x-sunset-route`/`x-sunset-duration-ms`를 실으며,
  업스트림에도 `x-request-id`와 W3C `traceparent`(수용·생성)를 전달하고 요청 로그에 기록합니다.
  `OTEL_EXPORTER_OTLP_ENDPOINT` 설정 시 스팬을 OTLP/HTTP JSON으로 배치 전송합니다.

## 암호화(경량화)

TLS가 기본 전제이며 본문 암호화는 라우트별 모드로 선택합니다.

- `encryptionMode`: `off`(신규 기본값, 암호화 본문 거부 `ENCRYPTION_NOT_ALLOWED`) /
  `optional`(평문·암호화 모두) / `required`(평문 거부 `ENCRYPTION_REQUIRED`).
  구버전 `requireEncryption`은 읽기 시 true→required, false→optional로 정규화되고 응답에는 둘 다 포함됩니다.
  데모 라우트는 암호화 흐름 확인용으로 `optional`입니다.
- v2 바이너리 프레이밍: 헤더 `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`,
  본문 `[0x02][nonce 12B][ciphertext+tag 16B]`, AES-256-GCM,
  AAD `sunset-gateway/v2|{routeSlug}|{clientAppId}`. 오버헤드는 29바이트로 고정됩니다.
- v1(`x-sunset-encrypted: aes-256-gcm` + `{iv,tag,data}` base64 JSON)은 optional/required에서 계속
  수용하고 로그 `encryptionVersion`에 `v1`/`v2`/`field`/`none`으로 기록합니다.
- 응답 암호화: `x-sunset-encrypt-response: v2` + v2 요청이고 스트리밍/다운로드가 아니면
  같은 키·새 nonce로 v2 프레이밍해 반환합니다(AAD `sunset-gateway/v2-response|...`).
- 필드 암호화: `x-sunset-encrypted-fields: a,b.c` + 값 `{"$enc":"<base64url v2 프레임>"}`을
  복호화해 평문 값으로 치환합니다(평문은 JSON 값으로 해석, 실패 시 문자열).
- 압축 순서: `x-sunset-content-encoding: gzip`이면 복호화 후 gunzip합니다(compress-then-encrypt).
  응답은 `compressResponse`(기본 true) + `Accept-Encoding: gzip` + 텍스트/JSON + 1KB 이상 +
  암호화 응답이 아닐 때 gzip으로 보냅니다.
- 클라이언트 키는 버전·지문(sha256 앞 16자)·발급일만 응답에 노출하고, 복호화 결과는
  프로세스 메모리에 캐시합니다(TTL 10분, 1000개 LRU, 교체 시 무효화).

## 게이트웨이 동작

- `ANY /gw/:slug/*` 중계, API 키 인증·허용 라우트, 세션(`POST /gw/_session`, 호출 시 연장),
  라우트별+클라이언트별 속도 제한(429 + `retry-after`), 타임아웃, 멱등 메서드 재시도
  (스트림 본문은 재생할 수 없어 재시도하지 않음), 헤더 주입, 요청 로그 기록.
- 다중 업스트림 `upstreams: [{url, weight, enabled}]` 가중 라운드로빈, 헬스체크 down 제외,
  서킷 브레이커는 업스트림 단위(Redis가 있으면 kv에 배치 공유). 헬스체크 API는 전체 업스트림 결과를 반환합니다.
- 응답 캐시 `cacheTtlSeconds`(기본 0): GET 200만, 키는 slug+경로+쿼리(+인증 라우트는 클라이언트),
  `x-sunset-cache: hit|miss` 헤더, 메모리 상한 항목 500·항목당 1MB.
- 일반 본문·응답은 버퍼링 없이 스트림 중계합니다(암호화·필드·캐시·압축 대상만 버퍼링).
  멀티파트는 파일 전체를 메모리에 올리지 않고 스트림으로 재인코딩하며 확장자·용량을 스트림 중 검사합니다.
  SSE(`text/event-stream`)는 타임아웃으로 끊지 않고, WebSocket upgrade(`/gw/:slug/*`, API 키 인증)를
  업스트림으로 터널링합니다.
- 핫패스: routes/clients/settings 스냅샷 캐시(TTL 2초, 관리자 쓰기 시 즉시 무효화),
  API 키 `lastUsedAt`는 60초 스로틀+비동기 기록, 요청 로그는 큐 배치 기록(250ms/100건, 포화 시 드롭 메트릭).

## 운영 API

- `GET /api/logs/export?format=csv|json` (`logs:view`, 목록과 같은 필터)
- `GET /api/admin/export` (`settings:view`): 설정·라우트·역할·클라이언트 메타데이터.
  비밀값·키 해시·비밀번호는 포함하지 않습니다.
- `POST /api/admin/import` (`settings:manage`): 같은 형식 복원. 기존 클라이언트 키는 유지하고
  신규 클라이언트는 키 없는 상태로 생성되며, 감사 로그가 남습니다.

- AI 분석은 규칙 기반을 항상 제공하고, `AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`이 있을 때만
  OpenAI 호환 `/chat/completions` 추가 분석을 수행합니다. 제안은 승인 전 반영되지 않습니다.
