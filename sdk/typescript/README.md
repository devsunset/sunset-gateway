# @sunset/gateway-sdk

SUNSET GATEWAY TypeScript 클라이언트 SDK입니다. 외부 의존성이 없고,
브라우저와 Node.js 18 이상에서 전역 `fetch`와 WebCrypto만으로 동작합니다.

- API 키 인증 (`x-api-key`)
- 세션 발급·자동 재사용 (`POST /gw/_session`, `x-session-token`), 만료 시 1회 재발급 재시도
- 클라이언트 메타 헤더 (`x-client-app`, `x-client-app-version`, `x-client-os`, `x-client-os-version`, `x-client-device`)
- 본문 암호화 v2 경량 바이너리 프레이밍 (AES-256-GCM) + 응답 복호화 + gzip 압축
- 민감 필드만 암호화하는 필드 암호화 (`encryptFields`)
- 멀티파트 업로드와 파일 다운로드
- 계약 오류 응답 `{error: {code, message}}`를 `SunsetGatewayError`로 변환

## 왜 경량화했나 (실측)

기존 v1은 `{iv, tag, data}` base64 JSON 봉투라 본문이 1KB일 때 약 **+39.9%**
커졌고, 1MB에서는 base64 인코딩(14.7ms)이 암호화 자체(2.3ms)의 약 6배였습니다.
요청마다 WebCrypto `importKey`도 반복했습니다(약 55µs). 모바일에서는 이 봉투와
키 재수입이 부담의 핵심이라 v2에서 둘 다 없앴습니다.

| 항목 | v1 (base64 JSON) | v2 (바이너리) |
| --- | --- | --- |
| 오버헤드 | 평문의 약 +33% + 봉투 | **평문 + 29바이트 고정** |
| 1KB 본문 | 약 1,399바이트 | 1,053바이트 |
| 1MB 인코딩 | 약 14.7ms | 없음 (바이너리 그대로) |
| 키 가져오기 | 요청마다 importKey | 클라이언트당 1회 캐시 |

## v2 형식

- 요청 헤더: `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`
- 본문: `[0x02][nonce 12바이트][ciphertext + GCM 태그 16바이트]`, AES-256-GCM
- AAD: `sunset-gateway/v2|{routeSlug}|{clientAppId}` — 라우트와 앱이 다르면 복호화가 거부됩니다.
- 응답 암호화를 원하면 SDK가 `x-sunset-encrypt-response: v2`를 보내고(기본 켜짐,
  `encryptResponse: false`로 끔), 응답 헤더가 `x-sunset-encrypted: v2`이면 같은 키로
  복호화합니다. 응답 AAD는 `sunset-gateway/v2-response|{routeSlug}|{clientAppId}`입니다.
- 압축: `compress: 'auto'`(기본)면 본문 1KB 이상일 때 gzip 후 암호화하고
  `x-sunset-content-encoding: gzip` 헤더를 붙입니다. `true`는 항상, `false`는 압축하지 않습니다.
  `CompressionStream`이 없는 환경에서는 압축을 생략합니다.

## TLS가 기본, 본문 암호화는 선택 옵션인 이유

전송 구간 보호는 **TLS(HTTPS)가 기본 전제**입니다. 본문 암호화는 TLS를 대체하는
것이 아니라, 게이트웨이 앞단(프록시·로그·캐시 등)에 평문이 남지 않게 하거나
라우트 정책상 본문 자체를 봉인해야 할 때 켜는 **선택 옵션**입니다. 그래서
암호화하지 않는 라우트는 평문 JSON 그대로 가고, 필요한 라우트만 `encrypt: true`
(또는 클라이언트 `encryptByDefault`)로 켭니다. 운영 환경에서는 게이트웨이를
반드시 HTTPS 뒤에 두십시오.

## 키 발급·교체

1. 관리자 콘솔에서 클라이언트를 등록하고 암호화 키를 **한 번 발급**받습니다.
2. 발급받은 base64 32바이트 키를 SDK 옵션 `encryptionKey`에 넣으면 끝입니다.
   앱 ID(`appId`, 기본값은 `app` 옵션과 동일)가 콘솔 등록값과 같아야 합니다.
3. 키를 교체(로테이션)할 때는 콘솔에서 새 키를 발급해
   `client.setEncryptionKey(newKey)`를 호출하거나 앱 설정을 바꿔 재배포합니다.
   SDK는 CryptoKey를 인스턴스에 캐시하므로 교체 시 캐시를 버리고 한 번만 다시 가져옵니다.

키를 앱에 넣는 방식이므로, 키가 유출되면 콘솔에서 폐기·재발급해야 합니다.
민감도가 높은 앱은 키를 서버에서 내려받는 구조를 별도로 검토하십시오.

## 사용 예제

```ts
import { SunsetGatewayClient } from '@sunset/gateway-sdk';

const client = new SunsetGatewayClient({
  baseUrl: 'https://gateway.example.com',
  apiKey: '발급받은 API 키',
  app: 'my-app', // appId 기본값도 이 값입니다. 콘솔 등록 앱 ID와 맞추십시오.
  appVersion: '1.0.0',
  os: 'Web',
  // 본문 암호화를 쓰는 라우트라면 콘솔에서 발급한 암호화 키(base64 32바이트)를 넣습니다.
  encryptionKey: 'base64로 인코딩된 32바이트 키',
  // encryptByDefault: true, // 모든 본문을 기본 암호화하려면
  // compress: 'auto',       // 기본값. 1KB 이상이면 gzip 후 암호화
  // encryptResponse: true,  // 기본값. 응답도 v2로 받아 복호화
});

// 세션이 필요한 라우트라면 먼저 세션을 발급합니다. 이후 요청에 자동으로 붙고,
// 만료 응답(SESSION_INVALID)을 받으면 한 번만 재발급해 재시도합니다.
await client.createSession();

// route는 라우트 슬러그, path는 업스트림 경로입니다. (GET /gw/sample/items)
const items = await client.get('sample', '/items', { query: { q: 'SDK', page: 1, pageSize: 20 } });

// 생성·수정·삭제
const created = await client.post('sample', '/items', { name: '새 아이템', price: 1000, stock: 5 });
await client.put('sample', `/items/${created.id}`, { price: 2000 });
await client.delete('sample', `/items/${created.id}`);

// 본문 전체 암호화 (라우트에 requireEncryption이 켜져 있을 때). 응답도 v2로 복호화됩니다.
const login = await client.post(
  'sample',
  '/auth/login',
  { username: 'demo', password: 'demo1234' },
  { encrypt: true },
);

// 파일 업로드 (브라우저 File/Blob 또는 {data, filename})
const uploaded = await client.upload('sample', '/files', fileInput.files[0]);

// 파일 다운로드
const { blob, filename } = await client.download('sample', `/files/${uploaded.file.id}/download`);
```

## 필드 암호화 (경량 선택지)

본문 전체를 암호화할 필요가 없고 비밀번호·주민번호 같은 **민감 필드만** 가리면
되는 경우의 경량 선택지입니다. 지정한 필드만 `{"$enc": "<base64url v2 프레임>"}`으로
바뀌고 나머지는 평문 JSON으로 나가며, `x-sunset-encrypted-fields` 헤더에
암호화된 경로 목록이 실립니다. 게이트웨이는 그 필드만 복호화해 업스트림에 넘깁니다.

```ts
await client.post(
  'sample',
  '/auth/login',
  { username: 'demo', password: 'demo1234', profile: { ssn: '123-45' } },
  { encryptFields: ['password', 'profile.ssn'] },
);
// 전송 본문: {"username":"demo","password":{"$enc":"..."},"profile":{"ssn":{"$enc":"..."}}}
// 헤더: x-sunset-encrypted-fields: password,profile.ssn
```

값은 JSON으로 직렬화해 암호화하므로 문자열·숫자·객체 타입이 그대로 복원됩니다.
없는 경로는 건너뜁니다. `encrypt`(전체)와 `encryptFields`(필드만)는 함께 쓸 수 없습니다.
독립 헬퍼 `encryptFields(body, fields, key, { routeSlug, clientAppId })`도 내보냅니다.

## 오류 처리

```ts
import { SunsetGatewayError } from '@sunset/gateway-sdk';

try {
  await client.get('sample', '/items');
} catch (error) {
  if (error instanceof SunsetGatewayError) {
    console.error(error.status, error.code, error.message);
  }
}
```

응답 복호화에 실패하면 `code`가 `DECRYPTION_FAILED`, 키가 없는데 암호화 응답을
받으면 `ENCRYPTION_KEY_REQUIRED`입니다.

## 옵션

| 옵션 | 설명 |
| --- | --- |
| `baseUrl` (필수) | 게이트웨이 주소 |
| `apiKey` (필수) | 클라이언트 API 키 |
| `app`, `appVersion`, `os`, `osVersion`, `device` | 클라이언트 메타 헤더 |
| `appId` | AAD용 클라이언트 앱 ID (기본값은 `app`과 동일) |
| `sessionToken` | 이미 발급받은 세션 토큰 |
| `encryptionKey` | 본문 암호화 키 (base64 문자열, `Uint8Array`, `CryptoKey`) |
| `encryptByDefault` | 모든 요청 본문을 기본 암호화 |
| `encryptResponse` | 응답 암호화 요청 여부 (기본 `true`, 요청별 덮어쓰기 가능) |
| `compress` | `'auto'`(기본, 1KB 이상 gzip) \| `true` \| `false` (요청별 덮어쓰기 가능) |
| `timeoutMs` | 요청 타임아웃 |
| `fetch` | 사용할 fetch 구현 (테스트 목 주입용) |

암호화 함수 `encryptBodyV2` / `decryptBodyV2` / `encryptFields` /
`importEncryptionKey`도 따로 내보내므로 직접 쓸 수 있습니다.
v1 `encryptBody` / `decryptBody`(base64 JSON 봉투)는 호환용으로만 남겼고
deprecated입니다. 새 코드는 v2를 쓰십시오.
