# 아키텍처

## 구성

```text
클라이언트 (웹·모바일·SDK)
        │  HTTPS(TLS가 기본 보호), API 키, 선택적 세션 토큰
        │  선택적 본문 암호화 v2 (라우트 encryptionMode)
        ▼
nginx (선택, TLS 종료·리버스 프록시·gzip·WebSocket/SSE 중계)
        ▼
게이트웨이 코어 (Go, 단일 정적 바이너리) ── Redis (속도 제한·세션·GET 캐시)
        │  라우트 매핑, 인증, 속도 제한, 재시도, 서킷 브레이커, 로그
        │  업스트림 다중 등록·가중 로드밸런싱, 응답 gzip, OTLP 트레이싱
        ▼
업스트림 서비스들 (샘플 서비스 포함)

관리 콘솔 (Next.js) ── 관리자 API (게이트웨이 코어의 /api) ── PostgreSQL
```

- `apps/gateway`: 게이트웨이 코어와 관리자 API.
  라우트·클라이언트·사용자·권한·로그·설정·AI 인사이트를 관리하고
  `/gw/:slug/*` 호출을 업스트림으로 중계합니다.
- `apps/console`: 관리 콘솔.
  대시보드, 라우트, 클라이언트, 요청 로그, 모니터링, 플레이그라운드,
  사용자, 역할·권한, AI 인사이트, 설정.
- `apps/client-test`: 웹 클라이언트 테스트 앱(3201).
  전체 시나리오를 실제 호출로 실행하는 쇼케이스입니다.
- `apps/sample-service`: 샘플 업스트림.
  로그인, CRUD, 파일 업로드/다운로드, 에코를 제공해
  설치 직후 한 바퀴 흐름을 증명합니다.
- `sdk/typescript`, `sdk/kotlin`: 클라이언트 SDK.
  API 키, 세션, 본문 암호화 v2(AES-256-GCM 바이너리 프레이밍)를 지원합니다.

## 암호화 경량화

기본 보호는 TLS이고, 본문 암호화는 라우트별 선택 옵션입니다.

- 라우트 `encryptionMode`: `off`(기본) / `optional` / `required`
- v2 프레이밍: `[0x02][nonce 12][ciphertext+tag]`,
  헤더 `x-sunset-encrypted: v2`, AAD로 라우트 슬러그·클라이언트 앱 ID 바인딩
- 응답 암호화, 필드 암호화(`$enc`), compress-then-encrypt(gzip) 지원
- v1 base64 JSON은 호환 유지·deprecated
- 게이트웨이는 복호화 지점이라 종단간 암호화가 아닙니다.
  위협 모델은 [security.md](security.md),
  실측 비용은 [performance.md](performance.md)를 참고하십시오.
- 복호화한 클라이언트 키는 메모리에 캐시해
  요청마다 저장 키 복호화를 반복하지 않습니다.

## 게이트웨이 기능

- 업스트림 다중 등록·가중 로드밸런싱, 헬스 체크, 서킷 브레이커, 재시도
- GET 응답 캐시(라우트별 TTL, 인증·세션·암호화 응답 제외)
- 응답 gzip, SSE/WebSocket 중계, 멀티파트 업로드·다운로드 중계
- 속도 제한(라우트·클라이언트별), 세션 토큰, API 키 인증
- 호출 로그·모니터링 집계, 로그 내보내기(JSON/CSV)
- 설정 백업/복원 API, 감사 로그
- OTLP 트레이싱(`OTEL_EXPORTER_OTLP_ENDPOINT` 설정 시)
- CORS(`CORS_ORIGINS`), 프록시 신뢰(`TRUST_PROXY`),
  본문 상한(`BODY_LIMIT_BYTES`) 환경 변수

## 기술 선택

- 게이트웨이 코어는 Go 1.24(표준 라이브러리 중심, goroutine 병렬 처리,
  단일 정적 바이너리)입니다. 콘솔·샘플·SDK는 Node.js 26 LTS 이미지,
  TypeScript, Next.js 16, React 19이며 로컬 개발은 Node 24 이상에서 동작합니다.
- PostgreSQL(JSONB 문서 저장 + 로그 테이블),
  Redis(속도 제한·세션·캐시).
  둘 다 없으면 메모리 폴백으로 로컬 실행과 테스트가 가능합니다.
  운영 배포는 Pod 구성에서 PostgreSQL·Redis를 함께 띄웁니다.
- 차트는 Chart.js(MIT), 아이콘은 lucide-react(ISC).
  오픈소스는 MIT 또는 Apache 2.0 등 허용 목록만 사용합니다
  ([licenses.md](licenses.md) 참고).

## 포트

| 구성 | 컨테이너 포트 | 호스트 기본 포트 |
| --- | --- | --- |
| 관리 콘솔 | 3000 | 3200 |
| 클라이언트 테스트 | 3201 | 3201 |
| 게이트웨이 | 8080 | 8280 |
| 샘플 서비스 | 8081 | 8281 |
| nginx | 80 | 8088 |
| PostgreSQL | 5432 | 55432 |
| Redis | 6379 | 56379 |

SUNSET CMS(3000/3001)와 충돌하지 않는 포트 체계를 씁니다.
환경 변수로 바꿀 수 있습니다.

## 배포

- 로컬·단일 서버: Podman + compose(`deploy/podman/compose.yaml`),
  또는 Quadlet(systemd) 단위 파일(`deploy/quadlet/`).
- 운영: Kubernetes 매니페스트(`deploy/kubernetes/`, kustomize)와
  Helm 차트(`deploy/helm/sunset-gateway/`).
  프로세스 1개 = 컨테이너 1개, OCI Containerfile(`deploy/container/`)만 사용합니다.
- `full-setup.bat` / `full-setup.sh` 하나로 Podman 확인부터 이미지 빌드,
  기동, 헬스 체크, 접속 안내까지 수행합니다.
  실패 시 기존 서비스 종료·재시작·제공자 재탐색으로 자동 복구하고,
  추적 파일을 수정하지 않습니다.
- nginx는 gzip, WebSocket 업그레이드, SSE 버퍼링 끔을 설정합니다.
  Ingress도 같은 방향으로 맞춥니다.
- CI(`.github/workflows/ci.yml`)가 타입 검사·테스트·빌드·비밀 스캔·
  라이선스 검사·벤치마크 스크립트 문법 검사·이미지 빌드·
  compose 실스택 스모크 테스트(v2 암호화 호출 포함)를 수행합니다.
- 자세한 배포·운영·백업·업그레이드 방법은
  [deployment.md](deployment.md)를 참고합니다.

## 보안

- 관리자 비밀번호는 환경 변수로 부트스트랩하고
  첫 로그인 시 변경을 강제합니다. 기본 비밀번호를 소스에 넣지 않습니다.
- API 키는 해시로만 저장하고 발급 시 한 번만 보여줍니다.
  본문 암호화 키는 서버 비밀값으로 암호화해 저장합니다.
- 권한은 DB의 역할·권한 체계로 관리하고,
  메뉴·라우트·API가 같은 권한 코드를 씁니다.
  메뉴에 안 보이는 화면은 직접 URL 접근도 거부합니다.
- AI 제안은 승인 전 자동 반영되지 않습니다.
  외부 AI 키가 없으면 규칙 기반 분석만 동작하고
  그 상태가 화면에 표시됩니다.
