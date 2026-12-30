# SUNSET GATEWAY 코어 (Go판)

Node판 게이트웨이(`apps/gateway`)의 미들웨어 코어를 Go로 재작성한 것입니다.
콘솔(Next.js)·SDK·클라이언트 테스트·프로토콜·DB 스키마·API 계약은 그대로이며,
이 바이너리로 교체해도 수정 없이 붙는 것을 목표로 합니다.

교체 이유: Node 단일 스레드 이벤트 루프가 gzip·암호화·JSON CPU 작업에 막히고
멀티코어를 쓰지 못합니다. Go판은 요청마다 goroutine으로 처리해 멀티코어를 쓰고,
AES-256-GCM 하드웨어 가속과 단일 정적 바이너리 배포를 얻습니다.

## 빌드·실행

```sh
cd apps/gateway
go build -o sunset-gateway .
./sunset-gateway            # 기본 포트 8280
```

정적 바이너리(컨테이너용):

```sh
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o sunset-gateway .
```

테스트:

```sh
go vet ./...
go test ./...
```

## 환경변수 (Node판과 동일)

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `GATEWAY_PORT` / `PORT` | `8280` | 게이트웨이 포트 |
| `HOST` | `0.0.0.0` | 바인딩 주소 |
| `DATABASE_URL` | (없음) | PostgreSQL 연결 문자열. 없거나 연결 실패 시 메모리 폴백(`/ready`에 노출) |
| `REDIS_URL` | (없음) | Redis 연결 문자열(`redis://`, `rediss://`). 없거나 실패 시 메모리 폴백 |
| `JWT_SECRET` | 개발용 기본값 | 운영에서는 반드시 교체. 클라이언트 암호화 키 at-rest 보호에도 사용 |
| `JWT_EXPIRES_IN` | `8h` | jsonwebtoken/ms 형식(`8h`, `30m`, `7d`, 단위 없는 숫자는 ms) |
| `JWT_ISSUER` | `sunset-gateway` | |
| `JWT_AUDIENCE` | `sunset-gateway-console` | |
| `ADMIN_USERNAME` | `admin` | 최초 관리자(시드) |
| `ADMIN_PASSWORD` | (없음) | 설정 시 최초 관리자를 만들고 첫 로그인 비밀번호 변경을 강제 |
| `SEED_DEMO` | `true` | 데모 라우트(`sample`)·클라이언트(`demo-web`) 시드 |
| `SAMPLE_SERVICE_URL` | `http://localhost:8281` | 데모 라우트 업스트림 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | (없음) | OpenAI 호환 외부 AI 분석. 없으면 규칙 기반만 동작 |
| `METRICS_TOKEN` | (없음) | 설정 시 `/metrics` 인증 필수, 없으면 루프백 전용 |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` |
| `CORS_ORIGINS` | (빈 목록) | 쉼표 구분 허용 오리진. 기본은 어떤 오리진도 반사하지 않음 |
| `TRUST_PROXY` | `false` | `true`/`false`/홉 수/신뢰 IP·CIDR 목록 |
| `BODY_LIMIT_BYTES` | `10485760` (10MB) | 일반 본문 상한 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (없음) | OTLP/HTTP 트레이스 수집 엔드포인트 |

## 계약 동일성

Node판과 같은 계약을 구현합니다.

- **헬스/메트릭**: `GET /health`, `/ready`(의존성 폴백·경고·구성 다운 시 503),
  `/metrics`(Prometheus 텍스트, 토큰/루프백 정책, 같은 지표 이름)
- **관리자 API 전부**: `/api/auth/login|me|change-password|logout`(로그인 잠금
  5회/5분, 쿠키 `sunset_token`, 첫 로그인 비밀번호 변경 강제),
  `/api/dashboard/summary`, `/api/routes` CRUD·toggle·health-check(전 업스트림),
  `/api/clients` CRUD·api-keys 발급/폐기·encryption-key 발급(지문·세대),
  `/api/logs`·`/api/logs/export`(csv/json)·`/api/logs/:id`, `/api/audit-logs`(해시 체인),
  `/api/monitoring/timeseries|breakdowns`, `/api/users` CRUD·reset-password,
  `/api/roles` CRUD·`/api/permissions`(16종), `/api/settings`(즉시 반영),
  `/api/admin/export|import`(비밀값 제외, 기존 키 유지),
  `/api/ai/status|analyze|suggestions` 승인/거부(승인 시 라우트 반영).
  권한 코드·시스템 역할(SUPER_ADMIN/OPERATOR/VIEWER)·오류 형식
  `{error:{code,message}}`·오류 코드·페이징(`items/total/page/pageSize`) 동일.
- **프록시**: `POST /gw/_session`, `/gw/:slug/*` — API 키 인증(`x-api-key`/
  `Authorization: ApiKey`), 허용 라우트, 세션 검사·만료 연장, 메서드 제한(405),
  다중 업스트림 가중 라운드로빈, 헬스 다운 제외, 서킷브레이커(업스트림 단위,
  half-open 단일 탐침), 멱등 재시도, 타임아웃(504), 속도 제한(429+`retry-after`,
  라우트·클라이언트), GET 응답 캐시(`x-sunset-cache`, 클라이언트 분리,
  no-store/private/set-cookie 제외), 응답 gzip(1KB 이상 텍스트), SSE(타임아웃 제외,
  즉시 flush), WebSocket 터널(쿼리 인증 지원, 인증 파라미터 제거),
  멀티파트 스트림 재인코딩(확장자·용량 검사), 다운로드 기록, SSRF 검사
  (`gateway.allowPrivateUpstream=false` 시 DNS 해석 사설 IP까지), CORS,
  요청 로그(비동기 배치 큐), traceparent 전파, `x-request-id`,
  `x-sunset-request-id/route/duration-ms/cache` 헤더, 커스텀 헤더 금지 목록.
- **암호화**: v2 바이너리 프레임 `[0x02][nonce 12B][ciphertext+tag]`
  (오버헤드 29바이트, AAD `sunset-gateway/v2|slug|appId`), v1 base64 JSON 봉투 호환,
  필드 암호화(`$enc`, 점 경로), v2 응답 암호화(AAD `v2-response`),
  compress-then-encrypt(`x-sunset-content-encoding: gzip`), 모드 3종
  (off 기본/optional/required)과 구버전 `requireEncryption` 정규화,
  키 지문(sha256 앞 16자), at-rest 암호화(JWT_SECRET 파생 키, Node판과 같은 형식이라
  기존 DB의 암호화 키를 그대로 읽음), 키 캐시(TTL 10분 LRU, 교체 시 무효화).
- **저장소**: PostgreSQL `documents`(JSONB) + `request_logs` 전용 테이블 스키마 동일
  (자동 생성 멱등), Redis KV 키 동일(`session:`, `rl:`, `login-fail:`, `circuit:`,
  `metrics:`), 메모리 폴백 동일, 서킷·메트릭 kv 공유 배치 반영, 감사 로그 해시 체인
  (GENESIS 시작, 같은 해시 입력), 시드(역할·설정·관리자·데모) 멱등,
  설정 9종과 실제 효과(세션 TTL, 업로드 제한, 서킷 임계값, 사설 업스트림, AI on/off 등),
  AI 규칙 기반 분석 + 외부 OpenAI 호환 호출, OTLP/HTTP JSON 스팬 배치 전송.
- **비밀번호/JWT 호환**: bcrypt cost 12(Node판 bcryptjs 해시를 그대로 검증),
  HS256 JWT 클레임(sub/username/iat/exp/iss/aud) 동일.

## 성능 설계

- 요청마다 goroutine, `GOMAXPROCS` 기본값으로 멀티코어 사용.
- 일반 프록시 본문·응답은 버퍼링 없이 스트림 중계(암호화·캐시 대상만 버퍼링).
- 업스트림 커넥션 풀(호스트당 유휴 64), 스냅샷 캐시(2초, 관리자 쓰기 시 즉시 무효화)로
  요청 경로에서 저장소 전체 조회를 반복하지 않음.
- 응답 캐시·키 캐시·서킷/LB·메트릭은 짧은 락만 잡고, 로그는 비동기 배치 큐로 기록.
- gzip·AES-GCM은 표준 라이브러리 구현(하드웨어 가속 포함)을 요청 goroutine에서 수행.

## 의존성과 라이선스

표준 라이브러리 중심입니다. JWT(HS256), Redis(RESP), WebSocket 터널, UUID는
표준 라이브러리로 직접 구현했습니다.

| 의존성 | 용도 | 라이선스 |
| --- | --- | --- |
| `github.com/jackc/pgx/v5` (+ pgpassfile, pgservicefile, puddle) | PostgreSQL | MIT |
| `golang.org/x/crypto` (bcrypt) | 비밀번호 해시 | BSD-3-Clause |
| `golang.org/x/sync`, `x/text` | 위 의존성의 간접 의존성 | BSD-3-Clause |

전부 상용 사용 가능한 라이선스이며 `go.mod`/`go.sum`에 버전이 고정되어 있습니다.

## Node판과의 차이 (정직한 목록)

동작 계약은 같지만 아래 세부 사항은 다릅니다.

1. **업스트림 `br`(Brotli) 응답**: 표준 라이브러리로 해제할 수 없어
   `content-encoding`을 유지한 채 그대로 통과시킵니다(Node판 fetch는 해제 후 재중계).
   이 경우 응답 캐시·응답 암호화·gzip 재압축을 적용하지 않습니다.
   gzip/deflate 업스트림 응답은 해제해 중계합니다.
2. **gunzip 상한**: gzip 요청 본문 해제 결과가 100MB를 넘으면
   `CONTENT_ENCODING_INVALID`로 거부합니다(Node판은 상한 없음, zip-bomb 방어).
3. **멀티파트 파일 20개 초과**: `400 UPLOAD_TOO_MANY_FILES`로 거부합니다
   (Node판은 스트림 오류로 502가 될 수 있음). 파일당 1GB·필드 1MB busboy
   절단 동작은 재현하지 않습니다(업로드 용량 설정 검사가 우선).
4. **검증 오류 메시지**: 오류 코드(`VALIDATION_ERROR` 등)와 상태 코드는 같지만
   zod의 영문 세부 메시지와 문구가 다를 수 있습니다.
5. **JSON 객체 키 순서**: Go map 직렬화로 키가 정렬됩니다(의미 동일).
   설정값·목록 정렬의 동점 순서, `localeCompare`와 바이트 비교의 미세 차이 가능.
6. **본문 파서 오류 시점**: 버퍼링 본문(암호화·gzip)이 상한을 넘으면 Node판은
   파서 단계에서 로그 없이 413을 반환하지만, Go판은 게이트웨이 헤더와 함께
   요청 로그를 남기고 413을 반환합니다(상태·코드 동일).
7. **로그 형식**: pino 대신 `log/slog` JSON 로그를 씁니다(필드명 일부 다름).
8. **PostgreSQL 연결 타임아웃**: 시작 시 5초 연결 타임아웃 후 메모리 폴백으로
   전환합니다(Node판은 드라이버 기본값). 쿼리 타임아웃 30초.
9. **Redis 클라이언트**: 필요한 명령만 구현했습니다. 클러스터·센티널·
   `redis://` 쿼리 옵션(tls 파라미터 등)은 지원하지 않습니다.
   `rediss://`는 시스템 루트 CA로 검증합니다.
10. **감사 로그 해시 체인**: Node판과 같은 한계로 다중 인스턴스에서는
    인스턴스별 체인이 갈라질 수 있습니다.
11. **SSRF DNS 검사**: Node판과 같은 TOCTOU 한계가 있습니다.
    `fc`/`fd`로 시작하는 호스트명을 사설 IP로 오판하던 Node판 동작은
    재현하지 않습니다(IP일 때만 검사).

## 미검증

- 실제 PostgreSQL·Redis 서버와의 연동(스키마·쿼리는 Node판과 동일하게 작성했으나
  이 환경에 서버가 없어 실측하지 못했습니다).
- Kubernetes/Podman 배포, TLS 종단, 콘솔 실브라우저 화면.
- 외부 AI 실호출, OTLP 수집기 실연동(테스트 서버로 전송 형식은 검증).
