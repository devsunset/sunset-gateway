# SUNSET GATEWAY HTML 클라이언트 테스트 페이지

`index.html` **단일 파일**로 동작하는 모바일 샘플 테스트 프로그램입니다.
외부 CDN·라이브러리 없이 인라인 CSS/JS만 쓰므로, 파일을 브라우저로 바로 열면
오프라인에서도 화면이 뜹니다. 원본 웹 클라이언트의 사용감
(서비스 타입 선택 → 필드 입력 → 전송 / 멀티파트 업로드 / 다운로드)을
SUNSET GATEWAY 규격(`/gw/:slug/*`, `x-api-key`, 세션, v2 암호화)으로 옮겼습니다.

기본 API 키·암호화 키와 데모 계정(`demo` / `demo1234`)은 **로컬 데모 전용**입니다.
운영에서는 콘솔에서 발급한 키로 교체하고 데모 클라이언트(`demo-web`)를 삭제하십시오.

## 여는 법

1. 게이트웨이(8280)와 샘플 서비스(8281)를 먼저 실행합니다.
2. `clients/web/index.html`을 브라우저로 엽니다. (더블클릭 또는 `file://` 경로)
3. 왼쪽 **접속 설정**에서 게이트웨이 주소·라우트 슬러그·클라이언트 앱 ID·API 키·암호화 키를
   확인합니다. 기본값은 로컬 데모(`http://localhost:8280`, `sample`, `demo-web`)입니다.
   설정은 브라우저 localStorage에만 저장되며, 비밀번호·세션·로그인 토큰은 저장하지 않습니다.
4. 모바일 단말 프레임 안에서 시나리오를 하나씩 실행하거나,
   상단 **전체 시나리오 실행**으로 한 번에 돌립니다.
   요청·응답 원문(비밀값은 가림), 상태 코드, 소요 시간, 추적 ID는 오른쪽 인스펙터에서 확인합니다.

정적 서버로 서빙해도 됩니다. 예를 들어 저장소 루트에서:

```bash
npx serve clients/web        # 또는 python3 -m http.server -d clients/web 8080
```

## CORS 안내

파일로 연 페이지는 오리진이 `null`이라, 게이트웨이가 허용하지 않으면
브라우저가 호출을 CORS로 막습니다. 화면 왼쪽 **CORS 안내** 패널이 현재 오리진 기준으로
설정값을 만들어 보여줍니다.

### 방법 1 · 게이트웨이에 오리진 허용

게이트웨이 실행 환경 변수에 페이지 오리진을 넣고 재시작합니다.

```bash
# 파일로 연 경우
CORS_ORIGINS=null

# 정적 서버(http://localhost:8080)로 서빙한 경우, 콘솔과 함께 허용하는 예
CORS_ORIGINS=http://localhost:8080,http://localhost:3200
```

주의: 현재 게이트웨이 CORS 허용 메서드는 `GET, HEAD, POST`뿐이라,
다른 오리진에서는 **수정(PUT)·삭제(DELETE)** 가 프리플라이트에서 막힙니다.
그 두 가지는 아래 프록시 경유(같은 오리진)에서 실행하십시오.
또한 CORS 노출 헤더가 설정돼 있지 않아, 다른 오리진에서는
`x-sunset-*` 응답 헤더를 JS가 읽지 못합니다. 이 페이지는 요청마다
`x-request-id`를 직접 보내 추적 ID를 표시하므로 그 영향은 없습니다.

### 방법 2 · 클라이언트 테스트 앱(3201) 프록시 경유

테스트 앱은 `/gw/*`, `/health`, `/ready`를 같은 오리진으로 중계하므로
CORS 없이 전 시나리오(PUT·DELETE 포함)가 동작합니다.

```bash
npm run dev -w @sunset/client-test   # http://localhost:3201
```

이 파일을 그 앱과 같은 오리진에서 서빙하거나, 테스트 앱 화면에서 같은 시나리오를
실행하십시오. 파일로 연 채 게이트웨이 주소만 `http://localhost:3201`로 바꾸면
여전히 다른 오리진이라 브라우저가 막을 수 있습니다.

## 시나리오 순서

모바일 단말 프레임 안의 번호 순서대로 실행하면 자연스럽습니다.
**전체 시나리오 원클릭**은 아래를 순서대로 실제 호출하고,
단계별 상태 코드·ms·추적 ID와 성공/실패를 표시한 뒤 만든 항목·파일을 정리합니다.

| 순서 | 시나리오 | 실제 호출 |
| --- | --- | --- |
| 0 | 서비스 타입 전송 | 로그인/로그아웃/조회/등록/수정/삭제/에코를 타입으로 골라 TEMP1~3 필드와 함께 전송. 암호화 끄기·v2·필드만 선택 가능 |
| 1 | 연결 확인 | `GET /health`, `GET /ready` |
| 2 | 로그인 · 세션 | `POST /gw/sample/auth/login`, `GET /auth/me`, `POST /gw/_session`, 세션 토큰 유·무 에코 비교, 로그아웃 |
| 3 | 에코 | `POST /gw/sample/echo` — 보낸 메시지가 그대로 돌아오는지 검증 |
| 4 | CRUD | `GET/POST /items`, `GET/PUT/DELETE /items/:id` — 검색, 목록에서 선택, 폼으로 등록·수정 |
| 5 | 파일 | 멀티파트 `POST /files`(진행률 표시), `GET /files`, `GET /files/:id/download`(크기 검증 후 저장). 샘플 파일 생성 버튼 포함 |
| 6 | 암호화 비교 | 같은 본문을 끄기·v2 전체·필드만(`secret`) 세 방식으로 `POST /echo` 전송해 전송 바이트·ms·복호화 일치를 비교 |
| 7 | SSE 수신 | `GET /gw/sample/events` 스트림을 fetch로 읽어 tick 이벤트 표시, 중지 가능 |
| 8 | 오류 케이스 | 잘못된 API 키 401, 없는 라우트 404, 빈 이름 등록 400, 틀린 비밀번호 401 — 기대 코드와 실제 코드를 대조 |
| 9 | 전체 시나리오 | 위 전부를 원클릭 실행 (연결→세션→로그인→에코→CRUD→파일→암호화 3종→SSE 3개→오류 2종→삭제 정리→로그아웃) |

## 암호화 규격

WebCrypto(AES-256-GCM)로 직접 구현했으며, `sdk/typescript/src/crypto.ts`와 동일합니다.

- v2 프레임: `[0x02][nonce 12바이트][ciphertext + GCM 태그 16바이트]`
  헤더 `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`
- 요청 AAD: `sunset-gateway/v2|{routeSlug}|{clientAppId}`
- 응답 AAD: `sunset-gateway/v2-response|{routeSlug}|{clientAppId}`
  (`x-sunset-encrypt-response: v2`로 요청하고, 암호화된 응답을 이 페이지가 복호화)
- 필드 암호화: 값 자리에 `{"$enc":"<base64url v2 프레임>"}`,
  헤더 `x-sunset-encrypted-fields: secret`
- 본문이 1KB 이상이면 gzip 후 암호화하고 `x-sunset-content-encoding: gzip`을 붙입니다.
- 라우트 `encryptionMode`가 `optional`/`required`여야 암호문이 처리됩니다.
  데모 라우트 `sample`은 `optional`입니다.
- WebCrypto는 보안 컨텍스트(HTTPS, localhost, 파일 열기 등)에서만 동작합니다.
