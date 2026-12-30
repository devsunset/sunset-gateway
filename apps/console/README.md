# SUNSET GATEWAY 관리 콘솔 (@sunset/console)

Next.js App Router 기반 관리 콘솔입니다. 관리자 API와 게이트웨이 호출은
`next.config.mjs`의 rewrites로 `GATEWAY_INTERNAL_URL`(기본 `http://localhost:8280`)에
프록시되므로 브라우저는 같은 오리진만 봅니다.

## 실행

```bash
npm run dev    # CONSOLE_PORT(기본 3200)
npm run build  # standalone 출력
npm run start
npm run typecheck
```

## 화면

`/login`, `/`(대시보드), `/routes`, `/clients`, `/logs`(요청·감사 로그),
`/monitoring`, `/users`, `/roles`, `/settings`, `/ai`, `/playground`.

- 권한 없는 메뉴는 숨기고 직접 URL 접근 시 거부 화면을 표시합니다.
- 스킨(다크/라이트/선셋)과 언어(KO/EN)는 개인 설정으로 localStorage에 저장되고 즉시 반영됩니다.
- 백엔드가 없으면 목 데이터를 보여주지 않고 오류 상태를 정직하게 표시합니다.
