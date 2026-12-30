# 오픈소스 라이선스

SUNSET GATEWAY 자체는 Apache License 2.0입니다([LICENSE](../LICENSE)).

의존성은 상용 판매·배포에 문제가 없도록 MIT, Apache 2.0, ISC, BSD 등
허용 목록 안의 라이선스만 사용합니다. CI가
`scripts/check-licenses.mjs`로 전체 npm 의존성 라이선스를 검사하고,
허용 목록 밖 라이선스가 섞이면 실패합니다. 아래 표는 주요 구성 요소이며,
전이 의존성까지 포함한 정확한 목록은 그 스크립트 출력과
`package-lock.json`이 기준입니다.

## 애플리케이션 의존성

| 구성 요소 | 용도 | 라이선스 |
| --- | --- | --- |
| Node.js | 런타임 | MIT |
| TypeScript | 언어·컴파일러 | Apache-2.0 |
| Go | 게이트웨이 코어 언어·표준 라이브러리 | BSD-3-Clause |
| pgx | PostgreSQL 드라이버 | MIT |
| golang.org/x/crypto | bcrypt | BSD-3-Clause |
| Next.js | 관리 콘솔·클라이언트 테스트 프레임워크 | MIT |
| React | 콘솔 UI | MIT |
| Fastify / @fastify/cors / @fastify/multipart | 샘플 서비스 | MIT |
| Zod | 샘플 서비스 입력 검증 | MIT |
| Chart.js | 모니터링 차트 | MIT |
| lucide-react | 아이콘 | ISC |
| OpenTelemetry 프로토콜(OTLP) | 트레이싱 형식. 게이트웨이는 표준 라이브러리로 직접 전송하며 별도 라이브러리를 쓰지 않습니다 | - |
| lightningcss | CSS 처리(전이 의존성) | MPL-2.0 |
| caniuse-lite | 브라우저 데이터(전이 의존성) | CC-BY-4.0 |
| sharp / libvips 바이너리 | Next.js 이미지 최적화(선택적 전이 의존성) | Apache-2.0 및 LGPL-3.0-or-later |

새 의존성을 추가할 때는 라이선스가 허용 목록(MIT, MIT-0, Apache-2.0, ISC,
BSD-2-Clause, BSD-3-Clause, 0BSD, Unlicense, CC0-1.0, MPL-2.0, CC-BY-4.0 등)에
있는지 먼저 확인하고, 이 표에 주요 항목을 추가하십시오. 허용 목록의 정확한
정의는 `scripts/check-licenses.mjs`의 `ALLOWED`에 있습니다.
sharp의 플랫폼별 선택적 바이너리(`@img/sharp-*`, LGPL)는 수정 없이 동적
링크 라이브러리로 쓰는 경우에 한해 이름으로 한정한 예외로 허용하며,
다른 LGPL 패키지는 검사에서 실패합니다.

Kotlin SDK와 Android 앱의 의존성은 Gradle 빌드 파일이 기준이며,
같은 허용 원칙을 적용합니다. 검사 스크립트는 npm 의존성만 검사하므로,
Go 모듈(`apps/gateway/go.mod`)과 Android 의존성은 표와 빌드 파일로
따로 확인하십시오.

벤치마크·부하 도구(`scripts/bench.mjs`, `scripts/load-test.mjs`)와
암호화 v2 프레이밍은 Node.js 표준 라이브러리(`node:crypto`, `node:zlib`)만
쓰므로 새 의존성이 없습니다.

## 인프라 이미지

애플리케이션과 별도로 배포되는 인프라 이미지는 각 프로젝트의 라이선스를 따릅니다.
이미지를 재배포하거나 상용 서비스에 쓸 때는 해당 라이선스 조건을 확인하십시오.

| 이미지 | 용도 | 라이선스 |
| --- | --- | --- |
| PostgreSQL 17 (Alpine) | 데이터베이스 | PostgreSQL License (허용형) |
| Redis 8 (Alpine) | 속도 제한·세션·캐시 | RSALv2 / SSPLv1 / AGPLv3 중 선택 (Redis Source Available License 계열) |
| nginx 1.27 (Alpine) | 리버스 프록시 | BSD-2-Clause |
| Node.js 26 (Alpine) | 앱 런타임 베이스 | MIT (Alpine Linux 구성 요소는 각 패키지 라이선스) |
| Go 1.24 (Alpine, 빌드 전용) | 게이트웨이 빌드 | BSD-3-Clause |
| Alpine 3.22 | 게이트웨이 런타임 베이스 | MIT 등 각 패키지 라이선스 |

Redis 이미지는 애플리케이션 코드에 포함되지 않고 별도 컨테이너로 실행됩니다.
라이선스 조건이 맞지 않는 환경에서는 Redis 프로토콜 호환 대체재
(예: Valkey, BSD-3-Clause)로 교체할 수 있습니다. 교체 시
compose·Quadlet·Kubernetes·Helm의 이미지 이름과 헬스 체크 명령
(`redis-cli ping` 호환 여부)을 함께 확인하십시오.

## 검사 방법

```bash
npm ci
node scripts/check-licenses.mjs
```

의존성 수와 라이선스별 집계가 출력되고, 위반이 있으면 어떤 패키지가
어떤 라이선스인지 알려주며 실패합니다.
