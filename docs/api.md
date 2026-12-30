# API 문서

게이트웨이 코어가 제공하는 두 가지 API를 설명합니다.

- **관리자 API** (`/api`): 콘솔과 운영 자동화가 쓰는 관리용 API
- **게이트웨이 호출** (`/gw`): 클라이언트 앱이 업스트림 서비스를 부르는 경로

기본 주소는 로컬 기준 `http://localhost:8280`입니다.
콘솔을 경유하면 같은 오리진의 `/api`, `/gw`로도 접근할 수 있습니다.
운영에서는 반드시 HTTPS로 호출하십시오.
기본 보호는 TLS이고 본문 암호화는 라우트별 선택 옵션입니다.
위협 모델은 [security.md](security.md),
비용 수치는 [performance.md](performance.md)를 참고하십시오.

## 공통 규칙

- 요청·응답 본문은 JSON입니다
  (파일 업로드·다운로드, v2 암호화 본문, SSE/WebSocket 제외).
- 목록 응답: `{ "items": [...], "total": 0, "page": 1, "pageSize": 20 }`
- 오류 응답: `{ "error": { "code": "...", "message": "..." } }`
- 목록 조회 파라미터:
  `?q=검색어&page=1&pageSize=20&sort=필드&order=asc|desc`와
  자원별 필터를 함께 쓸 수 있습니다.
- CORS 허용 오리진은 환경 변수 `CORS_ORIGINS`(쉼표 구분)로 정합니다.
  비어 있으면 CORS 헤더를 붙이지 않습니다.
- 요청 본문 상한은 환경 변수 `BODY_LIMIT_BYTES`입니다.
  멀티파트 업로드는 설정 `upload.maxBytes`도 함께 적용돼 작은 쪽이 한계입니다.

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
| `POST /api/auth/logout` | 로그아웃 |

## 관리자 API 자원

권한 코드가 없는 호출은 403으로 거부됩니다.

| 자원 | 엔드포인트 | 권한 |
| --- | --- | --- |
| 대시보드 | `GET /api/dashboard/summary` | `dashboard:view` |
| 라우트 | `GET/POST /api/routes`, `GET/PUT/DELETE /api/routes/:id`, `POST /api/routes/:id/health-check`, `POST /api/routes/:id/toggle` | `routes:view` / `routes:manage` |
| 클라이언트 | `GET/POST /api/clients`, `GET/PUT/DELETE /api/clients/:id`, `POST /api/clients/:id/api-keys`, `DELETE /api/clients/:id/api-keys/:keyId`, `POST /api/clients/:id/encryption-key` | `clients:view` / `clients:manage` |
| 로그 | `GET /api/logs`, `GET /api/logs/:id`, `GET /api/logs/export` | `logs:view` |
| 모니터링 | `GET /api/monitoring/timeseries?hours=24`, `GET /api/monitoring/breakdowns?hours=24` | `monitoring:view` |
| 사용자 | `GET/POST /api/users`, `GET/PUT/DELETE /api/users/:id`, `POST /api/users/:id/reset-password` | `users:view` / `users:manage` |
| 역할·권한 | `GET/POST /api/roles`, `GET/PUT/DELETE /api/roles/:id`, `GET /api/permissions` | `roles:view` / `roles:manage` |
| 설정 | `GET /api/settings`, `PUT /api/settings` | `settings:view` / `settings:manage` |
| 설정 백업/복원 | `GET /api/admin/export`, `POST /api/admin/import` | `settings:view` / `settings:manage` |
| AI | `GET /api/ai/status`, `POST /api/ai/analyze`, `GET /api/ai/suggestions`, `POST /api/ai/suggestions/:id/approve`, `POST /api/ai/suggestions/:id/reject` | `ai:view` / `ai:manage` |
| 감사 로그 | `GET /api/audit-logs` | `logs:view` |
| 헬스 | `GET /health`, `GET /ready` (인증 없음) | - |
| 메트릭 | `GET /metrics` (Prometheus 형식) | `METRICS_TOKEN` 설정 시 Bearer 토큰, 없으면 루프백만 |

### 라우트 필드

```json
{
  "id": "...",
  "slug": "sample",
  "name": "샘플 서비스",
  "description": "데모용 샘플 업스트림",
  "upstreamUrl": "http://sample:8081",
  "upstreamPath": "",
  "upstreams": [
    { "url": "http://sample:8081", "weight": 2, "enabled": true },
    { "url": "http://sample2:8081", "weight": 1, "enabled": true }
  ],
  "methods": ["GET", "POST", "PUT", "PATCH", "DELETE"],
  "authRequired": true,
  "sessionRequired": false,
  "encryptionMode": "off",
  "requireEncryption": false,
  "rateLimitPerMinute": 600,
  "timeoutMs": 10000,
  "retryCount": 0,
  "stripPrefix": true,
  "enabled": true,
  "tags": ["demo"],
  "headers": {},
  "healthPath": "/health",
  "cacheTtlSeconds": 60,
  "compressResponse": true,
  "lastHealthStatus": "unknown",
  "lastHealthAt": null,
  "createdAt": "2026-12-30T00:00:00.000Z",
  "updatedAt": "2026-12-30T00:00:00.000Z"
}
```

- `upstreams`: 업스트림 다중 등록입니다.
  가중치(`weight`) 비율로 나눠 보내고(가중 로드밸런싱),
  꺼진 항목(`enabled: false`)과 서킷이 열린 업스트림은 제외합니다.
  비어 있으면 `upstreamUrl` 하나만 씁니다.
- `encryptionMode`: 본문 암호화 모드입니다.
  `off`(기본, 평문만) / `optional`(평문·암호문 모두) /
  `required`(암호문만, 평문은 403).
  기존 `requireEncryption: true`는 `required`와 같게 취급합니다(호환).
- `cacheTtlSeconds`: GET 응답 캐시입니다.
  인증·세션·암호화가 걸린 응답과 `no-store` 응답은 캐시하지 않습니다.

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

API 키 발급(`POST /api/clients/:id/api-keys`) 응답에서만
평문 `apiKey`를 한 번 반환합니다.
암호화 키 발급(`POST /api/clients/:id/encryption-key`) 응답에서만
평문 `encryptionKey`(base64 32바이트)를 한 번 반환합니다.
이후 조회에서는 키 앞부분(prefix)과 보유 여부만 보입니다.
데모 클라이언트 키는 시드 시 고정 데모 키
`sg_demo_local_only_change_me`를 쓰며 로컬 데모 전용입니다.
운영에서는 `SEED_DEMO=false`로 재시작한 뒤 데모 클라이언트를 삭제하고
새 클라이언트를 만들어 키를 발급해 쓰십시오.
시드가 켜진 채 삭제만 하면 재시작 때 다시 생깁니다.

### 설정

```bash
curl -X PUT http://localhost:8280/api/settings \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  -d '{"values":{"gateway.defaultRateLimitPerMinute":300,"session.ttlMinutes":60}}'
```

설정 키 목록과 의미는 [guide.md](guide.md)의 설정 절을 참고하십시오.
변경은 저장 즉시 게이트웨이 동작에 반영됩니다.

### 로그 내보내기

```bash
curl "http://localhost:8280/api/logs/export?format=csv&q=sample" \
  -H "Authorization: Bearer <token>" -o gateway-logs.csv
```

`format`은 `json` 또는 `csv`입니다.
목록 조회와 같은 필터(`q`, 라우트·상태·기간)를 받습니다.
본문 평문과 비밀값은 내보내지 않으며, 내보내기는 감사 로그에 남습니다.

### 설정 백업/복원

```bash
# 백업 내보내기
curl http://localhost:8280/api/admin/export \
  -H "Authorization: Bearer <token>" -o sunset-gateway-backup.json

# 복원
curl -X POST http://localhost:8280/api/admin/import \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/json' \
  --data-binary @sunset-gateway-backup.json
```

백업에는 설정값과 라우트·클라이언트·역할 등 운영 설정이 들어갑니다.
API 키 평문, 암호화 키 평문, 비밀번호 해시는 포함하지 않으므로
복원한 환경에서는 키를 다시 발급해야 합니다.
복원은 형식을 먼저 검증하고 실패하면 아무것도 바꾸지 않으며,
적용 즉시 게이트웨이 동작에 반영되고 감사 로그에 남습니다.
데이터베이스 전체 백업과 비밀값 백업 절차는
[deployment.md](deployment.md)를 참고하십시오.

## 게이트웨이 호출

```text
ANY /gw/:slug/*
```

라우트의 업스트림(다중 등록 시 가중 로드밸런싱으로 선택한 하나)에
`upstreamPath + 나머지 경로`를 붙여 중계합니다.
쿼리, 헤더, 본문(멀티파트 포함)을 전달하고 응답도 돌려줍니다.
SSE(`text/event-stream`)와 WebSocket 업그레이드도 중계합니다.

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
- 클라이언트의 `allowedRouteSlugs`가 비어 있으면 모든 라우트를 허용하고,
  목록이 있는데 해당 슬러그가 없으면 거부됩니다.
- 키가 없거나 잘못되면 401, 허용되지 않은 라우트면 403을 반환합니다.

### 세션

세션이 필요한 라우트(`sessionRequired`)는
API 키에 더해 세션 토큰을 요구합니다.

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

세션 유효 시간은 설정 `session.ttlMinutes`를 따르고,
호출할 때마다 연장됩니다. 만료된 토큰은 거부되니 다시 발급받으십시오.

### 본문 암호화 v2 (권장)

라우트 `encryptionMode`가 `optional` 또는 `required`일 때 씁니다.
클라이언트에 암호화 키가 발급돼 있어야 합니다.

- 요청 헤더: `x-sunset-encrypted: v2`,
  `Content-Type: application/vnd.sunset.encrypted`
- 본문 프레임:
  `[0x02][nonce 12바이트][ciphertext + GCM tag 16바이트]`
  (AES-256-GCM)
- AAD(UTF-8): `sunset-gateway/v2|<slug>|<clientAppId>`
- 응답 암호화를 원하면 `x-sunset-encrypt-response: v2` 헤더를 붙입니다.
  응답 본문이 v2 프레임으로 오고 `x-sunset-encrypted: v2` 헤더가 붙습니다.
  응답 AAD는
  `sunset-gateway/v2-response|<slug>|<clientAppId>`입니다.
- compress-then-encrypt: 평문을 gzip 압축한 뒤 암호화하고
  `x-sunset-content-encoding: gzip` 헤더를 붙입니다.
  큰 JSON 본문에서만 쓰십시오([performance.md](performance.md)).

게이트웨이가 복호화해 업스트림에는 평문 JSON으로 전달합니다.
즉 게이트웨이는 복호화 지점이며 종단간 암호화가 아닙니다.
TLS와 함께 쓰십시오([security.md](security.md)).

Node.js 예제:

```js
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// key는 콘솔에서 발급받은 암호화 키를 base64 디코딩한 32바이트 값입니다.
function encryptV2(key, slug, appId, payload) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`sunset-gateway/v2|${slug}|${appId}`, "utf8"));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([Buffer.from([0x02]), nonce, data, cipher.getAuthTag()]);
}

function decryptV2(key, slug, appId, frame) {
  const decipher = createDecipheriv("aes-256-gcm", key, frame.subarray(1, 13));
  decipher.setAAD(
    Buffer.from(`sunset-gateway/v2-response|${slug}|${appId}`, "utf8"),
  );
  decipher.setAuthTag(frame.subarray(frame.length - 16));
  return Buffer.concat([
    decipher.update(frame.subarray(13, frame.length - 16)),
    decipher.final(),
  ]);
}

const response = await fetch("http://localhost:8280/gw/sample/items", {
  method: "POST",
  headers: {
    "Content-Type": "application/vnd.sunset.encrypted",
    "x-api-key": "<API 키>",
    "x-sunset-encrypted": "v2",
    "x-sunset-encrypt-response": "v2",
  },
  body: encryptV2(key, "sample", "demo-web", { name: "새 항목" }),
});
const frame = Buffer.from(await response.arrayBuffer());
const result = JSON.parse(
  decryptV2(key, "sample", "demo-web", frame).toString("utf8"),
);
```

TypeScript SDK와 Kotlin SDK는 이 과정을 대신 처리합니다.

### 필드 암호화

본문 전체가 아니라 민감한 필드만 암호화할 수 있습니다.
JSON 값 자리에 `{ "$enc": "<v2 프레임 base64url>" }`를 넣고,
AAD는 요청 v2와 같은 `sunset-gateway/v2|<slug>|<clientAppId>`이고,
필드 경로는 `x-sunset-encrypted-fields: user.ssn` 헤더로 알립니다.
게이트웨이가 업스트림 전달 전에 복호화해 원래 값으로 되돌립니다.
`encryptionMode`가 `optional`/`required`인 라우트에서만 처리합니다.

### 본문 암호화 v1 (호환 유지, deprecated)

기존 클라이언트를 위한 형식입니다. 새 클라이언트는 v2를 쓰십시오.

- 요청 헤더: `x-sunset-encrypted: aes-256-gcm`
- 본문 JSON: `{ "iv": "<base64>", "tag": "<base64>", "data": "<base64>" }`

AAD가 없고 크기가 약 33% 늘어납니다.
지원 종료 시점은 별도로 공지합니다.

### 캐시와 응답 압축

- 라우트 `cacheTtlSeconds`가 0보다 큰 GET 호출은 TTL 동안 캐시에서 응답합니다.
  응답 헤더 `x-sunset-cache: hit|miss`로 알 수 있습니다.
  인증·세션·암호화가 걸린 응답은 캐시하지 않습니다.
- 클라이언트가 `Accept-Encoding: gzip`을 보내면
  압축 가능한 평문 응답을 gzip으로 압축합니다.
  스트리밍(SSE/WebSocket)과 암호화 응답은 압축하지 않습니다.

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
| `x-sunset-cache` | GET 캐시 적중 여부 (`hit`/`miss`, 캐시 켠 라우트만) |
| `x-sunset-encrypted` | 응답이 암호화된 경우 `v2` |

주요 오류:

| 상태 | 의미 |
| --- | --- |
| 400 | 암호화 본문·필드 복호화 실패, 잘못된 프레임, 평문 거부(`required` 라우트), 암호문 거부(`off` 라우트) |
| 401 | API 키 또는 세션 토큰이 없거나 잘못됨 |
| 403 | 허용되지 않은 라우트, 비활성 클라이언트 |
| 404 | 등록되지 않은 라우트 슬러그 |
| 405 | 라우트가 허용하지 않는 메서드 |
| 413 | 본문·업로드 용량 초과(`BODY_LIMIT_BYTES`, `upload.maxBytes`) |
| 415 | 지원하지 않는 본문 형식(Content-Type) |
| 429 | 속도 제한 초과. `retry-after` 헤더만큼 기다리십시오 |
| 502 | 업스트림 연결 실패, 잘못된 업스트림 URL |
| 503 | 꺼진 라우트, 서킷 브레이커 열림, 사용 가능한 업스트림 없음 |
| 504 | 업스트림 타임아웃(`timeoutMs`) |

모든 호출은 성공·실패와 무관하게 요청 로그에 기록됩니다.
본문 평문은 기록하지 않습니다.

## 샘플 서비스 API

데모 업스트림의 API입니다.
게이트웨이를 거치지 않고 http://localhost:8281 로 직접 부를 수도 있습니다.
데이터는 메모리와 업로드 디렉터리에만 있어 재시작하면 초기화됩니다.

| 엔드포인트 | 설명 |
| --- | --- |
| `GET /` | 서비스 정보 |
| `GET /health` | 헬스 체크 |
| `POST /auth/login` | 데모 계정 로그인 `{username, password}` |
| `POST /auth/logout` | 로그아웃 |
| `GET /auth/me` | 내 정보 조회(Bearer 토큰) |
| `GET/POST /echo` | 요청 정보 에코 |
| `GET /events` | SSE tick 이벤트 스트림 |
| `GET/POST /items`, `GET/PUT/DELETE /items/:id` | CRUD 데모 |
| `POST /files` | 멀티파트 파일 업로드 |
| `GET /files`, `GET /files/:id` | 파일 목록·메타 조회 |
| `GET /files/:id/download`, `DELETE /files/:id` | 파일 다운로드·삭제 |

응답은 JSON이고 오류는 `{error:{code,message}}` 형식입니다.
데모 계정은 아이디 `demo`, 비밀번호 `demo1234`입니다.
로컬 데모 전용이니 운영 환경에서는 샘플 서비스를 끄거나
네트워크에서 분리하십시오.
