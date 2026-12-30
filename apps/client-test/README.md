# SUNSET GATEWAY 웹 클라이언트 테스트 앱

`@sunset/gateway-sdk` 실제 호출로 게이트웨이 전 기능(연결·세션·로그인·CRUD·파일·암호화 비교·SSE·WebSocket·429·오류·미니 부하·원클릭 전체 시나리오)을 체험하는 제품 쇼케이스입니다. 모든 결과는 실제 호출 결과이며, 오른쪽 인스펙터에서 요청/응답 원문·홉 타임라인·요청 추적 ID를 확인할 수 있습니다.

## 실행

```bash
# 루트에서 (게이트웨이 8280 + 샘플 8281이 먼저 떠 있어야 합니다)
npm run dev -w @sunset/client-test   # http://localhost:3201
```

## 환경변수

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `CLIENT_TEST_PORT` | `3201` | 앱 포트 |
| `NEXT_PUBLIC_GATEWAY_URL` | `http://localhost:8280` | 화면 표시·SDK 예제·WebSocket 직접 연결 주소 |
| `NEXT_PUBLIC_CONSOLE_URL` | `http://localhost:3200` | 콘솔 로그 링크 주소 |
| `GATEWAY_INTERNAL_URL` | `http://localhost:8280` | 서버 측 rewrite 프록시 대상 |

## 호출 경로 (CORS)

게이트웨이 CORS 기본값은 어떤 오리진도 허용하지 않으므로, HTTP/SSE 호출은 이 앱의 Next rewrite(`/gw/*`, `/health`, `/ready`)를 거쳐 같은 오리진으로 나갑니다. WebSocket은 rewrite가 upgrade를 중계하지 못해 게이트웨이 직접 주소(`ws://…/gw/sample/ws/echo?api_key=…`)로 연결하며, 화면에 그 사실을 표시합니다.

## 데모 키 주의

기본 API 키·암호화 키·데모 계정(`demo`/`demo1234`)은 **로컬 데모 전용**입니다. 운영 환경에서는 콘솔에서 발급한 키로 교체하고 데모 클라이언트(`demo-web`)를 삭제하십시오.
