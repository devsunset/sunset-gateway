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

기본 포트는 `GATEWAY_PORT`(기본 8280)입니다.

## 저장소와 폴백

- `DATABASE_URL`이 있으면 PostgreSQL(JSONB `documents` + 전용 `request_logs` 테이블, 시작 시 스키마 자동 생성),
  없거나 연결에 실패하면 메모리 저장소로 폴백합니다.
- `REDIS_URL`이 있으면 Redis(속도 제한·세션·로그인 제한), 없거나 실패하면 메모리 폴백입니다.
- 폴백 상태는 `GET /ready`(status: degraded, warnings)와 대시보드 `system`, `/metrics`의
  `sunset_gateway_dependency_fallback`에 정직하게 노출됩니다. 메모리 폴백은 재시작 시 데이터가 사라지고
  속도 제한·세션이 단일 인스턴스 기준으로 동작합니다.

## 보안 정책

- 관리자 비밀번호는 bcrypt, API 키는 SHA-256 해시+prefix만 저장하고 평문은 발급 응답에서 한 번만 반환합니다.
- 클라이언트 본문 암호화 키(AES-256-GCM 32바이트)는 `JWT_SECRET` 파생 키로 암호화해 저장합니다.
- 최초 관리자는 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 환경 변수로만 생성되며 첫 로그인 비밀번호 변경이 강제됩니다.
  기본 비밀번호는 소스에 없습니다.
- 데모 시드(`SEED_DEMO!=false`)의 고정 키 `sg_demo_local_only_change_me`와 데모 암호화 키
  (ASCII `0123456789abcdef0123456789abcdef`의 base64)는 **로컬 데모 전용**입니다. 운영에서는 `SEED_DEMO=false`로 끄십시오.
- SSRF: 업스트림 URL은 http/https만 허용하고 자격 증명 포함 URL을 거부합니다. 사설 IP 차단은
  설정 `gateway.allowPrivateUpstream=false`일 때 적용됩니다(기본 허용: 내부 서비스 중계가 본래 용도).
- 로그인 실패는 계정+IP 기준 5분 10회로 제한됩니다. 비밀값은 로그에 남기지 않습니다.

## 메트릭과 요청 추적

- `GET /metrics`: Prometheus 텍스트 형식. `METRICS_TOKEN`이 설정되면 `Authorization: Bearer <token>` 또는
  `x-metrics-token` 인증이 필요하고, 설정되지 않으면 루프백(내부)에서만 접근할 수 있습니다.
- 요청 추적 ID: 클라이언트의 `x-request-id`(영숫자·`._-`, 8~128자)를 수용하고 없으면 생성합니다.
  모든 응답에 `x-request-id`, 게이트웨이 응답에 `x-sunset-request-id`/`x-sunset-route`/`x-sunset-duration-ms`를 실으며,
  업스트림에도 `x-request-id`를 전달하고 요청 로그에 기록합니다.

## 게이트웨이 동작

- `ANY /gw/:slug/*` 중계, API 키 인증·허용 라우트, 세션(`POST /gw/_session`, 호출 시 연장),
  본문 암호화 복호화, 멀티파트 업로드(용량·확장자 설정 검사), 다운로드 스트리밍 중계,
  라우트별+클라이언트별 속도 제한(429 + `retry-after`), 타임아웃, 멱등 메서드 재시도,
  서킷 브레이커(설정 임계값·복구 시간, half-open 시험 호출), 헤더 주입, 요청 로그 기록.
- 멀티파트는 확장자·용량 검사를 위해 파트 단위로 읽어 재조립합니다(파일 전체를 메모리에 올리므로
  `upload.maxBytes` 설정이 곧 메모리 상한입니다). 다운로드와 일반 응답은 스트리밍으로 중계합니다.
- AI 분석은 규칙 기반을 항상 제공하고, `AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`이 있을 때만
  OpenAI 호환 `/chat/completions` 추가 분석을 수행합니다. 제안은 승인 전 반영되지 않습니다.
