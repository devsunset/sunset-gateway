# SUNSET GATEWAY

[![CI](https://github.com/devsunset/sunset-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/devsunset/sunset-gateway/actions/workflows/ci.yml)

모바일·웹 클라이언트와 백엔드 서비스 사이를 잇는 API 게이트웨이입니다.
클라이언트는 게이트웨이 하나만 바라보고, 실제 서비스 주소·인증·속도 제한·로그는
게이트웨이가 관리합니다. 관리 콘솔에서 라우트와 클라이언트를 등록하면
재배포 없이 바로 호출이 중계됩니다.

2016년에 시작된 기존 미들웨어 프로젝트의 구조(클라이언트 ↔ 게이트웨이 ↔ 서비스,
서비스 매핑, 호출 로그·모니터링, 세션 검사, 파일 중계)를 살려,
현대적인 기술 스택으로 전면 새로 만들었습니다. 감사 결과는
[docs/audit.md](docs/audit.md)에 있습니다.

![SUNSET GATEWAY 관리 콘솔 대시보드](docs/assets/dashboard.png)

## 아키텍처

```text
클라이언트 (웹·모바일·SDK)
        │  HTTPS(TLS가 기본 보호), API 키, 선택적 세션 토큰
        │  선택적 본문 암호화 v2 (라우트 encryptionMode, 기본 끔)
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

기본 보호는 TLS이고, 본문 암호화는 필요한 라우트만 켜는 선택 옵션입니다.
게이트웨이는 복호화 지점이라 본문 암호화는 종단간 암호화가 아닙니다.
위협 모델은 [docs/security.md](docs/security.md),
암호화 비용 실측은 [docs/performance.md](docs/performance.md)를 참고하십시오.

| 구성 | 역할 |
| --- | --- |
| `apps/gateway` | 게이트웨이 코어(Go)와 관리자 API. `/gw/:slug/*` 호출 중계, 라우트·클라이언트·사용자·권한·로그·설정·AI 인사이트 관리 |
| `apps/client-test` | 웹 클라이언트 테스트 앱(3201). 단말 시뮬레이터형 화면에서 전체 시나리오를 원클릭으로 실제 호출하고 요청·응답 원문과 홉 추적을 봅니다 |
| `apps/console` | 관리 콘솔. 대시보드, 라우트, 클라이언트, 요청 로그, 모니터링, 플레이그라운드, 클라이언트 테스트 링크, 사용자, 역할·권한, AI 인사이트, 설정 |
| `apps/sample-service` | 샘플 업스트림. 로그인, CRUD, 파일 업로드/다운로드, 에코로 설치 직후 한 바퀴 흐름 증명 |
| `sdk/typescript`, `sdk/kotlin` | 클라이언트 SDK. API 키, 세션, 본문 암호화 지원 |
| `deploy/` | Podman compose, Kubernetes, Helm, Quadlet, nginx 배포 정의 |

## 빠른 시작

Podman만 있으면 됩니다. 클론 후 설치 스크립트 하나를 실행하십시오.
비밀값 생성, 이미지 빌드, 기동, 헬스 체크, 접속 안내까지 자동으로 수행하고,
실패하면 기존 서비스 종료·머신 재시작·제공자 재탐색으로 자동 복구합니다.
여러 번 실행해도 재빌드로 밀려난 이 프로젝트의 옛 이미지는 기동 성공 후
자동으로 정리됩니다(다른 프로젝트 이미지는 건드리지 않습니다).

```bash
git clone https://github.com/devsunset/sunset-gateway.git
cd sunset-gateway
./install.sh        # Windows: install.bat
```

실행이 끝나면 접속 주소와 관리자 계정이 출력됩니다.

| 구성 | 주소 |
| --- | --- |
| 관리 콘솔 | http://localhost:3200 |
| 클라이언트 테스트 | http://localhost:3201 |
| nginx 경유 | http://localhost:8088 |
| 게이트웨이 헬스 | http://localhost:8280/health |
| 샘플 서비스 | http://localhost:8281/health |
| PostgreSQL | localhost:55432 |
| Redis | localhost:56379 |

포트는 SUNSET CMS(3000/3001)와 겹치지 않게 잡았고 `.env`에서 바꿀 수 있습니다.
관리자 비밀번호는 설치 스크립트가 무작위로 생성해 `.env`에 저장하며,
첫 로그인 후 변경이 강제됩니다. 기본 비밀번호는 소스에 없습니다.

데이터까지 지우고 새로 시작하려면 `./install.sh --reset`을 실행하십시오.
확인 프롬프트의 기본값은 취소이고, 비대화형 환경에서는 `--yes`를 붙입니다.

## 데모 흐름

1. **클라이언트 테스트**(http://localhost:3201)에서 전체 시나리오를 원클릭으로 실행합니다.
   연결→로그인→세션→CRUD→파일→암호화→SSE/WebSocket→오류→로그아웃 18단계가
   실제 호출로 돌고, 단계별 상태 코드·소요 시간·추적 ID가 표시됩니다.

   ![클라이언트 테스트 전체 시나리오](docs/assets/client-test.png)

2. 콘솔(http://localhost:3200)에 관리자 계정으로 로그인합니다.
   **플레이그라운드**에서 시드된 샘플 라우트를 골라 호출해 봅니다.
   데모 클라이언트 키 `sg_demo_local_only_change_me`는 로컬 데모 전용입니다.
   운영에서는 `SEED_DEMO=false`로 바꿔 재시작한 뒤 데모 클라이언트를 삭제하고,
   새 클라이언트를 만들어 키를 발급해 쓰십시오.
   시드가 켜진 채 삭제만 하면 재시작 때 데모 클라이언트가 다시 생깁니다.
3. **요청 로그**에서 방금 호출의 상태·소요 시간·클라이언트 메타를 확인합니다.
4. **모니터링**에서 시간대별 호출량과 OS·전송 방식·암호화 여부 집계를 봅니다.
5. **라우트**에서 내 서비스 주소를 등록하고, **클라이언트**에서 API 키를 발급하면
   바로 `GET /gw/<슬러그>/...` 형태로 호출할 수 있습니다.

샘플 서비스의 데이터는 메모리와 업로드 디렉터리에만 있어 재시작하면 초기화됩니다.
데모 전용이니 실제 데이터를 넣지 마십시오.

## 클라이언트 테스트 구성

미들웨어는 클라이언트에서 붙어 봐야 합니다. 같은 시나리오
(연결→로그인→세션→CRUD→파일→암호화→로그아웃)를 네 가지 클라이언트로 시험할 수 있습니다.

| 클라이언트 | 위치 | 여는 법 |
| --- | --- | --- |
| 웹 테스트 앱 | `apps/client-test` | 설치 후 http://localhost:3201 |
| HTML 클라이언트 | `clients/web/index.html` | 파일 하나를 브라우저로 열기 |
| Android 앱 | `clients/android` | Android Studio에서 열어 실행 |
| CLI | `scripts/client-test.mjs` | `node scripts/client-test.mjs` |

![HTML 클라이언트 전체 시나리오](docs/assets/client-web.png)

자세한 사용법은 [docs/client-test.md](docs/client-test.md)를 참고하십시오.

## 주요 기능

- **라우트 관리**: 슬러그 기반 매핑, 업스트림 다중 등록·가중 로드밸런싱,
  메서드 제한, 인증·세션 요구, 본문 암호화 모드(끄기 기본/선택/필수),
  GET 캐시, 속도 제한, 타임아웃, 재시도, 서킷 브레이커, 헬스 체크, 켜기/끄기
- **클라이언트 관리**: 앱별 API 키 발급·폐기(해시 저장, 발급 시 한 번만 표시),
  허용 라우트 제한, 클라이언트별 속도 제한, 본문 암호화 키
- **게이트웨이 호출**: 일반·멀티파트 업로드·다운로드·SSE/WebSocket 중계,
  쿼리·헤더·본문 전달, 세션 토큰 발급과 만료 연장, 응답 gzip,
  선택적 본문 암호화 v2(바이너리 프레이밍, 라우트·앱 ID AAD 바인딩, 응답·필드 암호화,
  compress-then-encrypt), 429와 `retry-after`.
  v1 base64 JSON은 호환 유지·deprecated
- **로그·모니터링**: 모든 호출 기록(라우트, 클라이언트, 상태, 소요 시간,
  전송 방식, 암호화 여부, 클라이언트 메타), 시간대별 추이와 breakdown 집계,
  로그 내보내기(JSON/CSV), OTLP 트레이싱(선택)
- **사용자·권한**: 역할 기반 권한(RBAC). 메뉴·화면·API가 같은 권한 코드를 쓰고,
  권한 없는 메뉴는 숨기며 직접 URL 접근도 거부합니다
- **설정**: 기본 속도 제한, 서킷 브레이커, 로그 보존, 업로드 제한, 세션 TTL 등.
  변경은 즉시 게이트웨이 동작에 반영되고, 설정 백업/복원 API를 제공합니다
- **AI 인사이트**: 로그 분석과 정책 제안. 외부 AI(OpenAI 호환) 키가 있으면 쓰고,
  없으면 규칙 기반 분석만 동작하며 그 상태가 화면에 표시됩니다.
  제안은 관리자가 승인하기 전에는 자동 반영되지 않습니다
- **콘솔**: 다크/라이트/선셋 스킨, 한국어·영어 전환, 검색·필터·정렬·페이징,
  확인 모달과 토스트, 플레이그라운드에서 실제 호출 테스트

## 클라이언트 호출 예제

```bash
# 세션 발급 (세션이 필요한 라우트용)
curl -X POST http://localhost:8280/gw/_session \
  -H "x-api-key: <발급받은 API 키>"

# 게이트웨이 호출
curl http://localhost:8280/gw/sample/echo \
  -H "x-api-key: <발급받은 API 키>" \
  -H "x-client-app: my-app" \
  -H "x-client-os: android"
```

TypeScript SDK(`sdk/typescript`)와 Kotlin SDK(`sdk/kotlin`)가 API 키 헤더,
세션 토큰 관리, 본문 암호화를 대신 처리합니다.

```ts
import { SunsetGatewayClient } from "@sunset/gateway-sdk";

const client = new SunsetGatewayClient({
  baseUrl: "http://localhost:8280",
  apiKey: "<발급받은 API 키>",
  app: "my-app",
  os: "Web",
});

await client.createSession(); // 세션이 필요한 라우트용, 이후 자동 첨부
const items = await client.get("sample", "/items", { query: { page: 1 } });
const created = await client.post("sample", "/items", { name: "새 아이템" });
```

암호화 본문 형식과 전체 API는 [docs/api.md](docs/api.md)를 참고하십시오.
샘플 서비스 데모 계정은 `demo` / `demo1234`입니다(로컬 데모 전용).

성능 실측과 부하 도구는 아래와 같습니다.

```bash
node scripts/bench.mjs        # 암호화 봉투 v1/v2, 알고리즘, 키 캐시 벤치마크
node scripts/load-test.mjs    # 실스택 부하 (요청/초, p50/p95)
```

## 배포 방식

| 방식 | 대상 | 문서 |
| --- | --- | --- |
| Podman compose | 로컬·단일 서버 | `deploy/podman/compose.yaml`, [docs/deployment.md](docs/deployment.md) |
| Quadlet | systemd 단일 서버 | `deploy/quadlet/` |
| Kubernetes | 운영 클러스터 | `deploy/kubernetes/` (kustomize) |
| Helm | 운영 클러스터 | `deploy/helm/sunset-gateway/` |

모든 이미지는 OCI Containerfile(`deploy/container/`)로 빌드하고,
프로세스 1개 = 컨테이너 1개 원칙을 지킵니다. PostgreSQL과 Redis가 없어도
메모리 폴백으로 로컬 실행과 테스트가 되지만, 운영 배포에서는 함께 띄웁니다.

## 로컬 개발

Node.js 24 이상(콘솔·샘플·SDK)과 Go 1.24 이상(게이트웨이 코어)이 필요합니다.

```bash
npm ci
npm run dev:gateway    # 게이트웨이(Go) http://localhost:8280
npm run dev:console    # 콘솔 http://localhost:3200
npm run dev:sample     # 샘플 http://localhost:8281
npm run typecheck
npm test
npm run build
```

환경 변수는 [.env.example](.env.example)과
[docs/contracts.md](docs/contracts.md)의 환경 변수 표를 참고하십시오.
관리자 계정을 만들려면 `ADMIN_USERNAME`과 `ADMIN_PASSWORD`를 지정해
게이트웨이를 처음 실행하면 됩니다.
개발 모드에서 콘솔까지 쓰려면 샘플 서비스도 함께 띄우고,
`SEED_DEMO=true`를 명시해야 샘플 라우트와 데모 클라이언트가 시드됩니다
(install이 만드는 `.env`에는 켜져 있습니다).

## 문서

- [docs/client-test.md](docs/client-test.md) — 클라이언트 테스트 가이드(웹 앱·HTML·Android·CLI)
- [docs/guide.md](docs/guide.md) — 콘솔 사용설명서(메뉴별 사용법)
- [docs/api.md](docs/api.md) — 관리자 API, 게이트웨이 호출, 암호화, 세션
- [docs/deployment.md](docs/deployment.md) — Podman/Quadlet/Kubernetes/Helm 배포와 운영
- [docs/audit.md](docs/audit.md) — 기존 프로젝트 감사 요약
- [docs/architecture.md](docs/architecture.md) — 아키텍처와 기술 선택
- [docs/contracts.md](docs/contracts.md) — 모듈 간 계약(개발 기준)
- [docs/security.md](docs/security.md) — 위협 모델, 보안 정책과 운영 수칙
- [docs/performance.md](docs/performance.md) — 암호화 비용 실측과 벤치마크
- [docs/licenses.md](docs/licenses.md) — 사용 오픈소스와 라이선스
- [docs/code-guide.md](docs/code-guide.md) — 코드 패턴 통일 규칙
- [CONTRIBUTING.md](CONTRIBUTING.md) — 기여 방법

## 라이선스

Apache License 2.0입니다. [LICENSE](LICENSE)를 참고하십시오.
사용한 오픈소스의 라이선스는 [docs/licenses.md](docs/licenses.md)에 정리했고,
CI가 의존성 라이선스를 검사합니다(`scripts/check-licenses.mjs`).
