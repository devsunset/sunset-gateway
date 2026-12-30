# API 문서

게이트웨이 코어가 제공하는 두 가지 API를 설명합니다.

- **관리자 API** (`/api`): 콘솔과 운영 자동화가 쓰는 관리용 API
- **게이트웨이 호출** (`/gw`): 클라이언트 앱이 업스트림 서비스를 부르는 경로

기본 주소는 로컬 기준 `http://localhost:8280`입니다.
콘솔을 경유하면 같은 오리진의 `/api`, `/gw`로도 접근할 수 있습니다.

## 공통 규칙

- 요청·응답 본문은 JSON입니다(파일 업로드·다운로드 제외).
- 목록 응답: `{ "items": [...], "total": 0, "page": 1, "pageSize": 20 }`
- 오류 응답: `{ "error": { "code": "...", "message": "..." } }`
- 목록 조회 파라미터: `?q=검색어&page=1&pageSize=20&sort=필드&order=asc|desc`
  와 자원별 필터를 함께 쓸 수 있습니다.

## 관리자 API 인증

```bash
curl -X POST http://localhost:8280/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<관리자 비밀번호>"}'
```

응답:

```json
{
  "token": "<JWT>",
  "user": { "id": "...", "username": "admin", "displayName": "...", "roles": ["..."] },
  "permissions": ["dashboard:view", "routes:view"],
  "mustChangePassword": false
}
```

이후 요청에는 `Authorization: Bearer <token>` 헤더를 붙입니다.
`mustChangePassword`가 true면 먼저 비밀번호를 바꿔야 합니다.

| 엔드포인트 | 설명 |
| --- | --- |
| `POST /api/auth/login` | 로그인, 토큰 발급 |
| `GET /api/auth/me` | 내 정보와 권한 조회 |
| `POST /api/auth/change-password` | 비밀번호 변경 `{currentPassword, newPassword}` |

## 관리자 API 자원

권한 코드가 없는 호출은 403으로 거부됩니다.

| 자원 | 엔드포인트 | 권한 |
| --- | --- | --- |
| 대시보드 | `GET /api/dashboard/summary` | `dashboard:view` |
| 라우트 | `GET/POST /api/routes`, `GET/PUT/DELETE /api/routes/:id`, `POST /api/routes/:id/health-check`, `POST /api/routes/:id/toggle` | `routes:view` / `routes:manage` |
| 클라이언트 | `GET/POST /api/clients`, `GET/PUT/DELETE /api/clients/:id`, `POST /api/clients/:id/api-keys`, `DELETE /api/clients/:id/api-keys/:keyId`, `POST /api/clients/:id/encryption-key` | `clients:view` / `clients:manage` |
| 로그 | `GET /api/logs`, `GET /api/logs/:id` | `logs:view` |
| 모니터링 | `GET /api/monitoring/timeseries?hours=24`, `GET /api/monitoring/breakdowns?hours=24` | `monitoring:view` |
| 사용자 | `GET/POST /api/users`, `GET/PUT/DELETE /api/users/:id`, `POST /api/users/:id/reset-password` | `users:view` / `users:manage` |
| 역할·권한 | `GET/POST /api/roles`, `GET/PUT/DELETE /api/roles/:id`, `GET /api/permissions` | `roles:view` / `roles:manage` |
| 설정 | `GET /api/settings`, `PUT /api/settings` | `settings:view` / `settings:manage` |
| AI | `GET /api/ai/status`, `POST /api/ai/analyze`, `GET /api/ai/suggestions`, `POST /api/ai/suggestions/:id/approve`, `POST /api/ai/suggestions/:id/reject` | `ai:view` / `ai:manage` |
| 감사 로그 | `GET /api/audit-logs` | `logs:view` |
| 헬스 | `GET /health`, `GET /ready` (인증 없음) | - |

### 라우트 필드

```json
{
  "id": "...",
  "slug": "sample",
  "name": "샘플 서비스",
  "description": "데모용 샘플 업스트림",
  "upstreamUrl": "http://sample:8081",
  "upstreamPath": "",
  "methods": ["GET", "POST", "PUT", "DELETE"],
  "authRequired": true,
  "sessionRequired": false,
  "requireEncryption": false,
  "rateLimitPerMinute": 600,
  "timeoutMs": 10000,
  "retryCount": 0,
  "stripPrefix": true,
  "enabled": true,
  "tags": ["demo"],
  "headers": {},
  "healthPath": "/health",
  "createdAt": "2026-12-30T00:00:00.000Z",
  "updatedAt": "2026-12-30T00:00:00.000Z"
}
```

### 클라이언트 필드

```json
{
  "id": "...",
  "name": "내 앱",
  "appId": "my-app",
  "description": "",
  "enabled": true,
  "allowedRouteSlugs": ["sample"],
  "rateLimitPerMinute": 600,
  "apiKeys": [
    { "id": "...", "prefix": "sg_...", "createdAt": "...", "lastUsedAt": null }
  ],
  "hasEncryptionKey": true,
  "createdAt": "2026-12-30T00:00:00.000Z",
  "updatedAt": "2026-12-30T00:00:00.000Z"
}
```

API 키 발급(`POST /api/clients/:id/api-keys`) 응답에서만 평문 `apiKey`를
한 번 반환합니다. 이후 조회에서는 앞부분(prefix)만 보입니다.
데모 클라이언트 키는 시드 시 고정 데모 키 `sg_demo_local_only_change_me`를 쓰며 로컬 데모 전용입니다. 운영에서는 데모 클라이언트를 삭제하거나 키를 폐기하십시오.
운영에서는 새 클라이언트를 만들어 키를 발급하십시오.

### 설정

```bash
curl -X PUT http://localhost:8280/api/settings \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  -d '{"values":{"gateway.defaultRateLimitPerMinute":300,"session.ttlMinutes":60}}'
```

설정 키 목록과 의미는 [guide.md](guide.md)의 설정 절을 참고하십시오.
변경은 저장 즉시 게이트웨이 동작에 반영됩니다.

## 게이트웨이 호출

```text
ANY /gw/:slug/*
```

라우트의 `upstreamUrl + upstreamPath + 나머지 경로`로 중계합니다.
쿼리, 헤더, 본문(멀티파트 포함)을 그대로 전달하고, 응답도 그대로 돌려줍니다.

```bash
curl http://localhost:8280/gw/sample/echo?hello=world \
  -H "x-api-key: <API 키>" \
  -H "x-client-app: my-app" \
  -H "x-client-app-version: 1.2.3" \
  -H "x-client-os: android" \
  -H "x-client-os-version: 15" \
  -H "x-client-device: pixel"
```

### 인증

- 헤더 `x-api-key: <key>` 또는 `Authorization: ApiKey <key>`
- 라우트 `authRequired`가 켜져 있으면 필수입니다.
- 클라이언트의 `allowedRouteSlugs`에 해당 슬러그가 없으면 거부됩니다.
- 키가 없거나 잘못되면 401, 허용되지 않은 라우트면 403을 반환합니다.

### 세션

세션이 필요한 라우트(`sessionRequired`)는 API 키에 더해 세션 토큰을 요구합니다.

```bash
# 세션 발급 (API 키 필요)
curl -X POST http://localhost:8280/gw/_session \
  -H "x-api-key: <API 키>"
# -> { "sessionToken": "...", "expiresAt": "..." }

# 세션 토큰을 붙여 호출
curl http://localhost:8280/gw/sample/items \
  -H "x-api-key: <API 키>" \
  -H "x-session-token: <세션 토큰>"
```

세션 유효 시간은 설정 `session.ttlMinutes`를 따르고, 호출할 때마다 연장됩니다.
만료된 토큰은 거부되니 다시 발급받으십시오.

### 본문 암호화

클라이언트에 암호화 키가 발급돼 있으면 요청 본문을 AES-256-GCM으로 암호화해
보낼 수 있습니다. 라우트 `requireEncryption`이 켜져 있으면 평문은 거부됩니다.

요청 형식:

- 헤더: `x-sunset-encrypted: aes-256-gcm`
- 본문 JSON: `{ "iv": "<base64>", "tag": "<base64>", "data": "<base64>" }`

게이트웨이가 클라이언트 암호화 키로 복호화해 업스트림에는 평문 JSON으로 전달합니다.

Node.js 예제:

```js
import { createCipheriv, randomBytes } from "node:crypto";

// key는 콘솔에서 발급받은 암호화 키를 base64 디코딩한 32바이트 값입니다.
function encryptBody(key, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

const response = await fetch("http://localhost:8280/gw/sample/items", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-api-key": "<API 키>",
    "x-sunset-encrypted": "aes-256-gcm",
  },
  body: JSON.stringify(encryptBody(key, { name: "새 항목" })),
});
```

TypeScript SDK와 Kotlin SDK는 이 과정을 대신 처리합니다.

### 클라이언트 메타 헤더

아래 헤더는 로그와 모니터링 집계에 쓰입니다. 가능한 한 보내 주십시오.

| 헤더 | 예 |
| --- | --- |
| `x-client-app` | `my-app` |
| `x-client-app-version` | `1.2.3` |
| `x-client-os` | `android`, `ios`, `web` |
| `x-client-os-version` | `15` |
| `x-client-device` | 기기 모델명 |

### 응답 헤더와 오류

모든 게이트웨이 응답에는 아래 헤더가 붙습니다.

| 헤더 | 의미 |
| --- | --- |
| `x-sunset-request-id` | 요청 추적 ID. 로그에서 같은 ID로 찾을 수 있습니다 |
| `x-sunset-route` | 처리한 라우트 슬러그 |
| `x-sunset-duration-ms` | 게이트웨이 처리 소요 시간(ms) |

주요 오류:

| 상태 | 의미 |
| --- | --- |
| 401 | API 키 또는 세션 토큰이 없거나 잘못됨 |
| 403 | 허용되지 않은 라우트, 비활성 클라이언트, 평문 거부(암호화 필수 라우트) |
| 404 | 등록되지 않았거나 꺼진 라우트 슬러그 |
| 405 | 라우트가 허용하지 않는 메서드 |
| 413 | 업로드 용량 초과(`upload.maxBytes`) |
| 429 | 속도 제한 초과. `retry-after` 헤더만큼 기다리십시오 |
| 502 | 업스트림 연결 실패 또는 서킷 브레이커 열림 |
| 504 | 업스트림 타임아웃(`timeoutMs`) |

모든 호출은 성공·실패와 무관하게 요청 로그에 기록됩니다.

## 샘플 서비스 API

데모 업스트림의 API입니다. 게이트웨이를 거치지 않고
http://localhost:8281 로 직접 부를 수도 있습니다.
데이터는 메모리와 업로드 디렉터리에만 있어 재시작하면 초기화됩니다.

| 엔드포인트 | 설명 |
| --- | --- |
| `GET /health` | 헬스 체크 |
| `POST /auth/login` | 데모 계정 로그인 `{username, password}` |
| `POST /auth/logout` | 로그아웃 |
| `GET /echo` | 요청 정보 에코 |
| `GET/POST /items`, `GET/PUT/DELETE /items/:id` | CRUD 데모 |
| `POST /files` | 멀티파트 파일 업로드 |
| `GET /files`, `GET /files/:id/download` | 파일 목록·다운로드 |

응답은 JSON이고 오류는 `{error:{code,message}}` 형식입니다.
데모 계정은 아이디 `demo`, 비밀번호 `demo1234`입니다. 로컬 데모 전용이니
운영 환경에서는 샘플 서비스를 끄거나 네트워크에서 분리하십시오.
