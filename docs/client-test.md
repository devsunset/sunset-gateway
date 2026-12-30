# 클라이언트 테스트 가이드

SUNSET GATEWAY를 클라이언트 입장에서 실제로 호출해
전 기능이 동작하는지 확인하는 도구들을 설명합니다.
모든 결과는 실제 호출 결과이며, 가짜 성공 표시는 없습니다.

도구는 다섯 가지입니다.
상황에 맞는 것을 고르십시오.

| 도구 | 위치 | 용도 |
| --- | --- | --- |
| 웹 클라이언트 테스트 앱 | `apps/client-test` (포트 3201) | 브라우저에서 화면으로 체험하고 요청/응답 원문을 확인 |
| HTML 클라이언트 | `clients/web/index.html` | 파일 하나를 브라우저로 열어 전체 20단계 실행 |
| Android 앱 | `clients/android` | Android Studio에서 열어 전체 15단계 실행 |
| CLI 테스트 클라이언트 | `scripts/client-test.mjs` | 터미널·CI에서 전체 시나리오를 한 번에 실행하고 종료 코드로 판정 |
| SDK 예제 | `sdk/typescript`, `sdk/kotlin/ClientTestExample.kt` | 내 앱 코드에 넣을 호출 방식 확인 |

모두 같은 흐름을 검증합니다.
연결/헬스, 세션 발급, 샘플 로그인/내 정보/로그아웃,
아이템 CRUD 한 바퀴, 파일 업로드/다운로드 내용 일치,
암호화 끄기/v2/필드 비교, 오류 케이스(잘못된 키 401 등)입니다.
도구마다 단계 수와 추가 항목이 다릅니다.
웹 앱(18단계)은 SSE·WebSocket 에코와 속도 제한(429) 체험이 있고,
CLI(28단계)는 SSE와 미니 부하까지 포함합니다.

## 준비

게이트웨이와 샘플 서비스가 먼저 떠 있어야 합니다.

```bash
./full-setup.sh        # Windows: full-setup.bat
```

또는 개발 모드로 각각 띄웁니다.
Node.js 24 이상과 Go 1.24 이상이 필요하고, 처음에는 `npm ci`를 먼저 실행하십시오.
콘솔 로그인을 쓰려면 게이트웨이를 처음 띄울 때
`ADMIN_USERNAME`과 `ADMIN_PASSWORD`를 지정해야 관리자 계정이 생깁니다.

```bash
npm ci
SEED_DEMO=true ADMIN_PASSWORD='<최초 관리자 비밀번호>' npm run dev:gateway  # 게이트웨이 http://localhost:8280
npm run dev:sample     # 샘플 서비스 http://localhost:8281
npm run dev:console    # 관리 콘솔 http://localhost:3200
```

| 구성 요소 | 기본 주소 | 역할 |
| --- | --- | --- |
| 관리 콘솔 | http://localhost:3200 | 라우트·클라이언트·키·로그 관리 |
| 웹 클라이언트 테스트 앱 | http://localhost:3201 | 브라우저 체험 화면 |
| 게이트웨이 | http://localhost:8280 | 클라이언트 호출 진입점 (`/gw/:slug/*`) |
| 샘플 서비스 | http://localhost:8281 | 데모 업스트림 (라우트 슬러그 `sample`) |

데모 구성은 시드로 자동 등록됩니다.
라우트 슬러그 `sample`(암호화 모드 `optional`),
클라이언트 앱 ID `demo-web`,
샘플 계정 `demo` / `demo1234`입니다.
데모 키 운영 주의는 아래 절을 꼭 읽으십시오.

## 웹 클라이언트 테스트 앱 (포트 3201)

브라우저에서 게이트웨이 전 기능을 체험하는 쇼케이스입니다.
TypeScript SDK(`@sunset/gateway-sdk`)로 실제 호출하며,
요청/응답 원문과 홉 타임라인, 요청 추적 ID를
인스펙터에서 확인할 수 있습니다.

```bash
# 게이트웨이(8280)와 샘플(8281)이 먼저 떠 있어야 합니다.
npm run dev -w @sunset/client-test   # http://localhost:3201
```

환경 변수로 주소를 바꿀 수 있습니다.

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `CLIENT_TEST_PORT` | `3201` | 앱 포트 |
| `NEXT_PUBLIC_GATEWAY_URL` | `http://localhost:8280` | 화면 표시·SDK 예제·WebSocket 직접 연결 주소 |
| `NEXT_PUBLIC_CONSOLE_URL` | `http://localhost:3200` | 콘솔 로그 링크 주소 |
| `GATEWAY_INTERNAL_URL` | `http://localhost:8280` | 서버 측 rewrite 프록시 대상 |

호출 경로 주의:
게이트웨이 CORS 기본값은 어떤 오리진도 허용하지 않으므로,
HTTP/SSE 호출은 이 앱의 Next rewrite(`/gw/*`, `/health`, `/ready`)를
거쳐 같은 오리진으로 나갑니다.
WebSocket은 rewrite가 upgrade를 중계하지 못해
게이트웨이 주소로 직접 연결하며, 화면에 그 사실을 표시합니다.
내 웹 앱에서 게이트웨이를 직접 부르려면
게이트웨이 환경 변수 `CORS_ORIGINS`에 앱 오리진을 명시하십시오.

화면에서 원클릭 전체 시나리오를 실행하면 18단계가 순서대로 돌고,
각 호출의 추적 ID를 눌러 콘솔 요청 로그로 이동할 수 있습니다.
CLI는 같은 흐름을 28단계로 더 잘게 나눠 검증합니다.

## CLI 테스트 클라이언트

터미널에서 전체 시나리오를 실행합니다.
TypeScript SDK를 실제로 import해 호출하므로
SDK 사용법 검증까지 겸합니다.

```bash
node scripts/client-test.mjs
```

로컬 게이트웨이가 떠 있으면 옵션 없이 바로 돕니다.
단계마다 통과/실패, HTTP 상태 코드, 소요 시간(ms),
추적 ID가 한 줄로 출력되고,
암호화 비교 표와 부하 결과(p50/p95)가 이어집니다.
실패한 단계가 하나라도 있으면 종료 코드 1,
사용법·설정 오류는 종료 코드 2라서 CI에 그대로 넣을 수 있습니다.

### 자주 쓰는 실행 형태

```bash
# 일부 시나리오만
node scripts/client-test.mjs --scenario crud,files,encryption

# 부하를 키워서 (요청 200건, 동시 20)
node scripts/client-test.mjs --scenario load --load 200 --concurrency 20

# 부하 없이 빠르게
node scripts/client-test.mjs --load 0

# 결과를 JSON 파일로 (진행 표시는 stderr, JSON만 stdout)
node scripts/client-test.mjs --json > result.json

# 원격 게이트웨이 (발급받은 키 필수)
node scripts/client-test.mjs \
  --base-url https://gateway.example.com \
  --api-key <API 키> \
  --encryption-key <base64 32바이트> \
  --app-id my-app --route sample

# 시나리오 목록과 전체 도움말
node scripts/client-test.mjs --list-scenarios
node scripts/client-test.mjs --help
```

### 옵션

| 옵션 | 기본값 | 설명 |
| --- | --- | --- |
| `--base-url` | `http://localhost:8280` | 게이트웨이 주소 (env `SUNSET_GATEWAY_URL`) |
| `--api-key` | 로컬이면 데모 키 | 클라이언트 API 키 (env `SUNSET_API_KEY`) |
| `--encryption-key` | 로컬이면 데모 키 | 암호화 키 base64 32바이트 (env `SUNSET_ENCRYPTION_KEY`) |
| `--app-id` | `demo-web` | 클라이언트 앱 ID. 암호화 AAD에 들어가므로 콘솔 등록값과 같아야 합니다 |
| `--route` | `sample` | 라우트 슬러그 |
| `--scenario` | 전체 | 쉼표 목록. 예: `--scenario crud,files` |
| `--load` | `50` | 부하 시나리오 요청 수. `0`이면 건너뜁니다 |
| `--concurrency` | `10` | 부하 시나리오 동시성 |
| `--username` / `--password` | `demo` / `demo1234` | 샘플 로그인 계정 |
| `--timeout` | `10000` | 요청 타임아웃(ms) |
| `--sdk` | `auto` | SDK 로딩 방식 `auto`/`dist`/`source` |
| `--json` | 끔 | 최종 결과 JSON만 stdout으로 출력 |
| `--verbose` | 끔 | 단계마다 추적 ID 전체와 상세 정보 출력 |
| `--no-color` | 끔 | 색상 없이 출력 (`NO_COLOR`도 존중) |

데모 키 기본값은 **로컬 주소에서만** 적용됩니다.
원격 주소를 지정하면 `--api-key`가 없이는 실행을 거부합니다.
암호화 키가 없으면 암호화 시나리오를 건너뛰고 그 사실을 결과에 표시하며,
건너뛴 단계가 있으면 종료 코드 1로 끝납니다
(`--load 0`으로 명시적으로 끈 부하 단계만 예외입니다).

### SDK 로딩 방식

CLI는 빌드 산출물 `sdk/typescript/dist`가 있으면 그것을 쓰고,
없으면 저장소의 tsx로 SDK 소스(`sdk/typescript/src`)를
직접 실행합니다.
즉 SDK를 빌드하지 않은 상태에서도 CLI가 돕니다.
어느 쪽을 썼는지는 실행 첫머리에 표시됩니다.

```bash
node scripts/client-test.mjs --sdk source   # 소스 직접 사용 강제
node scripts/client-test.mjs --sdk dist     # 빌드 산출물 강제
npm run build -w @sunset/gateway-sdk        # SDK 빌드
```

### 출력 읽는 법

```text
[crud]
  ✓ 통과  crud/아이템 생성              HTTP  201     8.7ms  req=sunset-cli-a236ae-010
  ✓ 통과  crud/삭제 후 조회 404         HTTP  404    67.9ms  req=sunset-cli-a236ae-015
```

- `✓ 통과` / `✗ 실패` / `- 건너뜀`:
  단계 판정입니다. 실패하면 다음 줄에 오류 코드와 메시지가 나옵니다.
- `HTTP` 열: 실제 응답 상태 코드입니다.
  오류 케이스 단계는 기대한 401/404가 와야 통과입니다.
- `ms` 열: 그 단계의 실제 소요 시간입니다.
  암호화 단계는 3회 실행 합계이고, 비교 표에 중앙값이 따로 나옵니다.
- `req=` 열: 요청 추적 ID입니다.
  콘솔 로그 연결법은 아래 절을 보십시오.

암호화 비교 표는 같은 본문을 `/echo`로 보내
방식별 전송 바이트와 중앙값 시간을 비교합니다.
v2 프레임 오버헤드는 고정 29바이트이고,
본문이 1KB 이상이면 gzip 자동 압축이 걸립니다.
필드 암호화는 지정한 필드만 `{"$enc": ...}`으로 바뀝니다.
응답 바이트는 에코 응답(헤더 포함) 기준이라 방식마다 다릅니다.

부하 단계는 아이템 목록 조회를 동시 호출해
성공 건수, 초당 처리량, p50/p95/p99를 출력합니다.
CLI 계측이 포함된 수치이므로 순수 부하 실측은
`scripts/load-test.mjs`를 쓰십시오([performance.md](performance.md)).
데모 클라이언트와 라우트의 속도 제한은 분당 600건이라
`--load`를 크게 잡으면 429가 섞일 수 있습니다.
그 경우 실패로 표시되며, 제한을 올리려면 콘솔에서 조정하십시오.

### JSON 출력

`--json`을 주면 진행 표시는 stderr로 가고
stdout에는 결과 JSON만 나옵니다.
키와 토큰은 JSON에 포함되지 않습니다.

```json
{
  "ok": true,
  "runId": "a236ae",
  "baseUrl": "http://localhost:8280",
  "summary": { "total": 28, "passed": 28, "failed": 0, "skipped": 0 },
  "steps": [
    {
      "scenario": "crud",
      "name": "아이템 생성",
      "status": "pass",
      "httpStatus": 201,
      "ms": 8.7,
      "requestId": "sunset-cli-a236ae-010",
      "detail": "id=...",
      "error": null
    }
  ],
  "encryption": [],
  "load": { "requests": 50, "p50Ms": 49.9, "p95Ms": 84.2 }
}
```

## SDK 예제

### TypeScript

CLI와 웹 앱이 쓰는 SDK입니다.
자세한 사용법은 `sdk/typescript/README.md`를 보십시오.

```ts
import { SunsetGatewayClient } from '@sunset/gateway-sdk';

const client = new SunsetGatewayClient({
  baseUrl: 'http://localhost:8280',
  apiKey: '<API 키>',
  app: 'demo-web', // appId 기본값도 이 값입니다. 콘솔 등록 앱 ID와 맞추십시오.
  encryptionKey: '<base64 32바이트>',
});

await client.createSession(); // 이후 요청에 세션 토큰 자동 첨부
const items = await client.get('sample', '/items', { query: { q: 'SDK' } });
const created = await client.post('sample', '/items', { name: '새 아이템', price: 1000 });
await client.delete('sample', `/items/${created.id}`);

// 본문 전체 암호화 (응답도 v2로 복호화)
const login = await client.post(
  'sample',
  '/auth/login',
  { username: 'demo', password: 'demo1234' },
  { encrypt: true },
);

// 민감 필드만 암호화
await client.post(
  'sample',
  '/auth/login',
  { username: 'demo', password: 'demo1234' },
  { encryptFields: ['password'] },
);
```

### Kotlin (Android)

`sdk/kotlin/SunsetGatewayClient.kt`가 클라이언트 본체이고,
`sdk/kotlin/ClientTestExample.kt`가 CLI와 같은 시나리오를
Kotlin으로 실행하는 예제입니다.
세션, 로그인, CRUD, 업로드/다운로드 내용 일치,
암호화 비교, 오류 처리, 로그아웃까지 단계별로 출력합니다.
사용법과 의존성은 `sdk/kotlin/README.md`를 보십시오.

> Kotlin 클라이언트 본체는 Android 앱 빌드(CI `assembleDebug`)에 포함돼
> 컴파일이 검증됩니다. `ClientTestExample.kt` 예제 파일 자체는
> 그 빌드에 포함되지 않으므로, 실제 프로젝트에 넣을 때 한 번 확인해 주세요.

## 시나리오 목록

CLI `--scenario`의 목록입니다(웹 앱 전체 실행은 같은 흐름의 18단계입니다).
일부만 골라 실행해도 세션 발급 같은 준비 단계는
자동으로 먼저 실행되어 결과에 표시됩니다.
테스트가 만든 아이템과 파일은 삭제 단계에서 정리됩니다.

| 시나리오 | 단계 | 확인 내용 |
| --- | --- | --- |
| `health` | 게이트웨이 헬스 | `GET /health` 200, 상태 `ok` |
| | 게이트웨이 준비 상태 | `GET /ready` 200. 메모리 폴백 등 경고가 있으면 표시 |
| | 샘플 에코 | API 키+세션으로 `/echo` 호출, 메타 헤더 전달과 인증 헤더 비노출 확인 |
| `session` | 세션 발급 | `POST /gw/_session` 토큰과 만료 시각 |
| | 세션 재사용 확인 | 이후 요청에 `x-session-token` 자동 첨부 |
| `auth` | 샘플 로그인 | `demo`/`demo1234` 로그인 토큰 발급 |
| | 내 정보 조회 | Bearer 토큰으로 `/auth/me` |
| | 로그아웃 | `/auth/logout` |
| | 로그아웃 후 내 정보 거부 | 같은 토큰으로 401 |
| `crud` | 아이템 생성/조회/검색/수정/삭제 | 201 생성부터 삭제까지 한 바퀴 |
| | 삭제 후 조회 404 | 지운 아이템은 404 |
| `files` | 파일 업로드 | 멀티파트 업로드, 서버 크기 일치 |
| | 파일 다운로드·내용 일치 | sha256 해시까지 같은지 확인 |
| | 파일 삭제·목록 확인 | 삭제 후 목록에서 사라짐 |
| `encryption` | 암호화 끄기 (평문) | 같은 본문을 평문으로 전송 |
| | v2 전체 암호화 (gzip 자동) | 1KB 이상 본문 gzip 후 v2 프레임 |
| | v2 전체 암호화 (압축 끔) | 평문 + 29바이트 고정 오버헤드 확인 |
| | 필드 암호화 (password만) | 지정 필드만 암호화, 나머지는 평문 JSON |
| `sse` | SSE tick 수신 | `/events`에서 tick 2건 수신, 순서 증가 확인 |
| `errors` | 잘못된 API 키 401 | 틀린 키는 401 |
| | API 키 없음 401 | 키 없이 호출하면 401 |
| | 없는 라우트 404 | 등록 안 된 슬러그는 404 |
| | 잘못된 로그인 비밀번호 401 | 샘플 로그인 실패는 401 |
| `load` | 미니 부하 | 동시 호출 성공률, 처리량, p50/p95/p99 |

암호화 단계는 게이트웨이가 복호화한 본문이
업스트림 에코에 원본 그대로 닿았는지까지 확인합니다.
즉 바이트 수만 재는 것이 아니라 왕복이 실제로 되는지 봅니다.

## 데모 키 운영 주의

데모 클라이언트 `demo-web`의 API 키와 암호화 키,
샘플 계정 `demo`/`demo1234`는 **로컬 데모 전용**입니다.
고정값이 소스와 문서에 공개돼 있으므로
운영 환경에 그대로 두면 누구나 호출할 수 있습니다.

운영으로 넘어갈 때는 반드시 다음을 하십시오.

1. 콘솔에서 실제 클라이언트를 등록하고
   API 키와 암호화 키를 새로 발급받습니다.
   키 평문은 발급 응답에서 한 번만 보입니다.
2. 게이트웨이 환경 변수 `SEED_DEMO=false`로 바꿔 재시작한 뒤
   데모 클라이언트 `demo-web`를 삭제합니다.
   시드가 켜진 채 삭제만 하면 재시작 때 다시 생깁니다.
3. 샘플 서비스를 끄거나 네트워크에서 분리합니다.
   샘플 데이터는 메모리 기반 데모입니다.
4. 게이트웨이를 HTTPS 뒤에 둡니다.
   본문 암호화는 TLS를 대체하지 않습니다([security.md](security.md)).
5. CLI와 웹 앱에 발급받은 키를 지정합니다.
   CLI는 원격 주소에서 데모 키 기본값을 쓰지 않으므로,
   키를 지정하지 않으면 실행 자체가 거부됩니다.

## 콘솔 로그와 추적 ID 연결

모든 게이트웨이 호출에는 추적 ID가 붙습니다.
응답 헤더 `x-sunset-request-id`로 돌아오고,
요청 로그에도 같은 ID로 기록됩니다.
클라이언트가 `x-request-id` 헤더로 직접 지정할 수도 있습니다.

CLI는 실행마다 `sunset-cli-<실행ID>-<순번>` 형식의
추적 ID를 지정합니다.
그래서 콘솔 로그 검색어에 `sunset-cli-<실행ID>`를 넣으면
그 실행의 호출만 모아 볼 수 있습니다.
실행 ID는 CLI 첫머리와 마지막 줄에 표시됩니다.

확인 순서:

1. CLI 출력에서 단계의 `req=` 값이나 실행 ID를 복사합니다.
2. 콘솔(http://localhost:3200)에 관리자 계정으로 로그인합니다.
   첫 로그인이면 비밀번호 변경을 먼저 마쳐야 합니다.
3. 요청 로그 메뉴 검색어에 추적 ID(또는 `sunset-cli-<실행ID>`)를 넣습니다.
4. 라우트, 클라이언트, 메서드, 경로, 상태 코드,
   소요 시간, 암호화 여부(`encrypted`)를 확인합니다.

API로 직접 조회할 수도 있습니다.

```bash
# 관리자 토큰 발급
curl -X POST http://localhost:8280/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<관리자 비밀번호>"}'

# 추적 ID 부분 문자열 검색
curl "http://localhost:8280/api/logs?q=sunset-cli-a236ae" \
  -H "Authorization: Bearer <토큰>"

# 추적 ID 정확히 일치
curl "http://localhost:8280/api/logs?requestId=sunset-cli-a236ae-010" \
  -H "Authorization: Bearer <토큰>"
```

웹 앱에서는 인스펙터의 추적 ID에서
콘솔 로그로 바로 이동하는 링크를 제공합니다.
요청 로그에는 본문 평문과 비밀값이 기록되지 않으므로,
암호화 호출도 메타데이터만 남습니다.

## 문제 해결

| 증상 | 원인 후보 | 조치 |
| --- | --- | --- |
| 연결 거부, 헬스 단계 실패 | 게이트웨이가 안 떠 있음 | `npm run dev:gateway` 또는 full-setup 실행, `--base-url` 확인 |
| 세션 발급 401 `API_KEY_INVALID` | API 키가 틀렸거나 클라이언트 비활성 | 콘솔에서 클라이언트 상태와 키 확인. 데모 키는 로컬 시드에서만 유효 |
| 400, 평문/암호문 거부 | 라우트 `encryptionMode`와 호출 방식 불일치 | `required` 라우트는 본문 전체 암호화 필수, `off` 라우트는 암호문 거부. 콘솔에서 모드 확인 |
| 404, 없는 라우트 | 슬러그 오타 또는 라우트 꺼짐 | `--route` 값과 콘솔 라우트 목록 확인 |
| 암호화 단계 복호화 실패 | 암호화 키 또는 앱 ID 불일치 | `--app-id`가 콘솔 등록 앱 ID와 같은지, 키가 그 클라이언트 발급 키인지 확인 |
| 부하 단계 429 | 속도 제한 초과 | `--load`를 줄이거나 콘솔에서 클라이언트·라우트 제한 조정 |
| SSE 단계 시간 초과 | 업스트림 중단 또는 프록시 버퍼링 | 샘플 서비스 상태 확인. 앞단 프록시가 있으면 SSE 버퍼링 끄기 |
| 웹 앱에서 CORS 오류 | 게이트웨이 `CORS_ORIGINS` 미설정 | 웹 앱 rewrite 경로 사용이 기본입니다. 직접 호출하려면 오리진 명시 |
| 준비 상태 degraded 경고 | DB/Redis 없이 메모리 폴백 중 | 로컬 데모에서는 정상입니다. 운영에서는 의존성 연결 확인 |

관련 문서:
[api.md](api.md) 게이트웨이 호출과 암호화 형식,
[performance.md](performance.md) 암호화 비용 실측,
[security.md](security.md) 위협 모델,
[guide.md](guide.md) 콘솔 운영 가이드.
