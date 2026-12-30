# @sunset/gateway-sdk

SUNSET GATEWAY TypeScript 클라이언트 SDK입니다. 외부 의존성이 없고,
브라우저와 Node.js 18 이상에서 전역 `fetch`와 WebCrypto만으로 동작합니다.

- API 키 인증 (`x-api-key`)
- 세션 발급과 자동 첨부 (`POST /gw/_session`, `x-session-token`)
- 클라이언트 메타 헤더 (`x-client-app`, `x-client-app-version`, `x-client-os`, `x-client-os-version`, `x-client-device`)
- 본문 암호화 AES-256-GCM (계약 형식 `{iv, tag, data}` base64 + `x-sunset-encrypted: aes-256-gcm`)
- 멀티파트 업로드와 파일 다운로드
- 계약 오류 응답 `{error: {code, message}}`를 `SunsetGatewayError`로 변환

## 사용 예제

```ts
import { SunsetGatewayClient } from '@sunset/gateway-sdk';

const client = new SunsetGatewayClient({
  baseUrl: 'http://localhost:8280',
  apiKey: '발급받은 API 키',
  app: 'my-app',
  appVersion: '1.0.0',
  os: 'Web',
  // 본문 암호화를 쓰는 라우트라면 관리자 콘솔에서 발급한 암호화 키(base64 32바이트)를 넣습니다.
  encryptionKey: 'base64로 인코딩된 32바이트 키',
});

// 세션이 필요한 라우트라면 먼저 세션을 발급합니다. 이후 요청에 자동으로 붙습니다.
await client.createSession();

// route는 라우트 슬러그, path는 업스트림 경로입니다. (GET /gw/sample/items)
const items = await client.get('sample', '/items', { query: { q: 'SDK', page: 1, pageSize: 20 } });

// 생성·수정·삭제
const created = await client.post('sample', '/items', { name: '새 아이템', price: 1000, stock: 5 });
await client.put('sample', `/items/${created.id}`, { price: 2000 });
await client.delete('sample', `/items/${created.id}`);

// 본문 암호화 (라우트에 requireEncryption이 켜져 있을 때)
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

## 옵션

| 옵션 | 설명 |
| --- | --- |
| `baseUrl` (필수) | 게이트웨이 주소 |
| `apiKey` (필수) | 클라이언트 API 키 |
| `app`, `appVersion`, `os`, `osVersion`, `device` | 클라이언트 메타 헤더 |
| `sessionToken` | 이미 발급받은 세션 토큰 |
| `encryptionKey` | 본문 암호화 키 (base64 문자열, `Uint8Array`, `CryptoKey`) |
| `encryptByDefault` | 모든 요청 본문을 기본 암호화 |
| `timeoutMs` | 요청 타임아웃 |
| `fetch` | 사용할 fetch 구현 (테스트 목 주입용) |

암호화 함수 `encryptBody` / `decryptBody`도 따로 내보내므로 직접 쓸 수 있습니다.
