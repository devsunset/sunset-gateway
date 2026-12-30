# SUNSET GATEWAY 작업 원장

최종 갱신: 2026-12-31 (KST)

## 현재 단계
7/7 완료 후 4차 고도화(게이트웨이 코어 Go 교체) 완료, 설치·문서 전수 재감사 반영 중
(통합 커밋·CI 통과 확인 전 초안)

## 완료
- 1/7 기존 소스 전체 감사: 원본 3,342파일·206MB, 소스만 부분 체크아웃해 모듈·기능·보안 결함 확정 (docs/audit.md)
- 2/7 아키텍처 확정: TypeScript 모노레포, 게이트웨이/콘솔/샘플/SDK,
  PostgreSQL·Redis·nginx, 포트 체계 (docs/architecture.md)
- 3/7 저장소 생성: devsunset/sunset-gateway 공개 저장소 생성 확인 (201), 토픽 등록, 작업본 ~/workspace/sunset-gateway 단일화

## 진행 중
- 전수 재감사 통합: 설치·문서·배포 정의 정합성 수정 반영, 커밋·푸시와 CI 확인 대기
- 다음은 사용자 PC full-setup 실행 확인

## 완료 추가
- 4/7 전면 재구현: 게이트웨이·콘솔·샘플·SDK·배포·CI·문서 병렬 구현 완료
- 5/7 Pod 배포 정의: compose·Containerfile·Kubernetes·Helm·Quadlet·full-setup (실기동은 CI 검증)
- 6/7 통합 검수: 타입검사·테스트 39개·빌드 통과, 로컬 실스택 핵심 흐름 실측, 전 화면 캡쳐 검수 후 결함 6건 수정·재캡쳐

## 남은 것
- 사용자 PC에서 full-setup 실행 확인, 실기기·Kubernetes 실클러스터 검증
- 외부 AI 실호출 검증(키 필요)
- Kotlin SDK 본체는 Android 앱 빌드로 컴파일 검증됨. 예제 파일은 미포함

## 차단 요소
- 로컬 감사 환경에 Podman·Go·Helm·kubectl이 없어 컨테이너 기동과
  Helm 렌더링은 CI에서 검증한다.

## 다음 보고 지점
- 전수 재감사 통합 후 CI 전체 통과와 사용자 PC full-setup 실행 결과

## 고도화 기준 (사용자 추가 지시 2026-12-30)
기존 소스를 그대로 옮기지 않는다. 구현 내용을 파악해 잘못된 부분은 고치고, 개선할 부분은 상용 제품 기준으로 고도화까지 한다.
최종 보고에 감사 결함·개선 항목별 구현 대조표를 포함한다. 대조 항목:
- 개인키·인증서 저장소 포함 → 비밀값 환경 변수 주입, 비밀 스캔 CI
- 공개 기본 관리자 계정 → 환경 변수 부트스트랩 + 첫 로그인 강제 변경
- 고정 키 RSA 파라미터 암호화 → 클라이언트별 AES-256-GCM, 키 암호화 저장·교체 가능
- MD5·eval·평문 http → 제거, TLS는 nginx/업스트림 정책으로
- 평문 설정 파일 → 환경 변수 + .env.example만 추적
- 중복 UI 2벌·단일 파일 1,076줄 → 모듈 분리, 코드 가이드
- 지원 종료 의존성 → 최신 안정 버전, 라이선스 검사 CI
- 테스트·CI·컨테이너 없음 → 전수 테스트, CI, Pod 배포, 원클릭 셋업
- 게이트웨이 당연 기능: 헬스체크, 서킷브레이커, 재시도, 타임아웃, rate limit, API 키/인증 정책, 요청 추적 ID, 메트릭, 감사 로그

## CI 결과
- 원격 main c25ac3e 기준 CI 4개 잡 전체 통과: ShellCheck,
  타입 검사·테스트·빌드·스캔, 컨테이너 이미지 빌드,
  compose 실스택 스모크(PostgreSQL·Redis 포함 전 서비스 healthy).
- 이 상태 문서 갱신 커밋은 문서 전용이라 CI를 건너뜁니다([skip ci]).

## 2차 고도화 (2026-12-30, 완료)

사용자 지시: 다시 검토해 고도화. 암호화는 종단간 프로토콜 추가가 아니라
"우리 암호화 방식이 무겁다"는 지적에 따라 경량화가 목표.
시스템 보안 검사가 저장소 콘텐츠를 실행 위험으로 표시했으나
사용자가 "그래도 진행해줘"로 명시 승인함.

### 경량화 전 실측 (Intel Xeon Platinum 8321HC, Node 24)
- 1MB 본문: AES-256-GCM 암호화 2.3ms, base64 JSON 봉투 인코딩 14.7ms, 크기 +33.3%
- 16KB: 봉투 +33.7%, 인코딩 131µs vs 암호화 79µs
- 1KB: 봉투 +39.9%, 요청마다 키 복호화 59µs, WebCrypto importKey 55µs/회
- ChaCha20-Poly1305는 AES-NI CPU에서 AES-GCM보다 느림(1MB 4.0ms)
- 요청 경로 부수 비용: routes/clients 전체 조회, 설정 개별 조회 약 5회,
  API 키 인증 시 lastUsedAt DB 쓰기, 로그 저장을 응답 전에 대기

### 2차 단계
- [완료] 게이트웨이 코어: v2 바이너리 프레이밍, 암호화 모드 off/optional/required,
  키 캐시, 핫패스 캐시, 다중 업스트림 LB, GET 캐시, 스트리밍, SSE/WS,
  로그 내보내기·백업 API, 보안 수정(CORS·JWT·로그인 잠금·감사 해시 체인)
- [완료] SDK(TS/Kotlin): v2 기본, 키 재사용, 압축, 필드 암호화, 응답 복호화
- [완료] 콘솔: 암호화 3단 선택, 다중 업스트림 UI, 키 지문/교체, 내보내기·백업 UI
- [완료] 배포·문서·벤치마크: bench/load 스크립트, performance.md, 위협 모델 명시
- [완료] 통합 검수: 전 테스트·빌드·캡쳐, 실스택 전후 벤치마크, 커밋·푸시·CI 확인

### 2차 통합 검수 결과 (2026-12-30)
- 전체 타입검사·린트(경고 0)·빌드 통과, 테스트 79건 통과
  (게이트웨이 41, 샘플 12, SDK 26).
- 로컬 실스택(메모리 폴백): 스모크 전체 통과(v2 요청·응답 암호화 포함),
  SDK 평문/v2/필드/gzip 실호출, 로그·내보내기·백업 API 확인.
- 실스택 부하 plain/v1/v2 오류 0건, 수치는 docs/performance.md.
  봉투 크기 +33~40% → 고정 29바이트, 1MB 인코딩 14.7ms → 1.30ms.
- 콘솔 전 화면 캡쳐(데스크톱·태블릿·모바일): 대시보드·모니터링
  가로 넘침 결함을 찾아 그리드 최소 너비 수정 후 넘침 0 재확인.
  플레이그라운드 v2 실호출 성공, 콘솔 오류 0건.
- 통합 중 수정: 문서·스모크·벤치 AAD/필드 형식/백업 엔드포인트를
  실제 구현 계약으로 정정, 벤치 페이로드 유효 JSON화.
- 미검증: 사용자 PC full-setup.bat, Kubernetes 실클러스터·Quadlet·TLS,
  Kotlin 컴파일, 외부 AI 실호출, PostgreSQL/Redis 실스택(CI compose가 검증).

## 3차 클라이언트 테스트 고도화 (2026-12-30)
- 웹 클라이언트 테스트 앱 apps/client-test(3201): 단말 시뮬레이터형, 원클릭 전체 18단계,
  요청 인스펙터·홉 추적, 암호화 비교, SSE/WebSocket, 429·미니 부하, SDK 예제.
- HTML 클라이언트 clients/web/index.html: 단일 파일, 원본 서비스 타입 전송 구성 현대화, 전체 20단계.
- Android 앱 clients/android: Kotlin+Compose, 전체 15단계, assembleDebug 빌드 검증, CI 빌드 잡 추가.
- CLI scripts/client-test.mjs: 시나리오 9종, 전체 28/28 실측, 추적 ID로 콘솔 로그 연결.
- 게이트웨이 CORS 메서드(PUT/PATCH/DELETE)·노출 헤더 확장, Kotlin SDK KDoc 컴파일 버그 수정.
- compose·Containerfile·Kubernetes·Helm·Quadlet·full-setup·CI에 클라이언트 테스트 앱 포함,
  콘솔 메뉴에서 클라이언트 테스트로 링크.
- 미검증: Android 에뮬레이터/실기기 실행·화면 캡쳐, 사용자 PC full-setup.bat.

## 4차 게이트웨이 코어 Go 교체 (2026-12-30)
- 게이트웨이 코어를 Node(Fastify)에서 Go 단일 정적 바이너리로 재작성해 교체.
  환경 변수·포트·API 계약은 유지하고 Node판 소스는 제거했다.
- 같은 조건 실측: 처리량 2~4.8배, 부하 후 RSS 310MB → 28MB
  (docs/performance.md의 Node vs Go 비교).
- CI에 Go vet·테스트가 추가됐고, Android 빌드 잡을 포함해 5개 잡 구성이다.
- 설치·문서 전수 재감사: full-setup 양쪽, compose·Quadlet·Kubernetes·
  Helm·nginx 정의, 문서·README·사용설명서와 실제 동작(Go 코어, 클라이언트
  테스트 웹/HTML/Android/CLI, 암호화 v2 경량화, 포트, 데모 흐름)을 대조해
  낡은 내용과 배포 정의 불일치를 수정했다.
  포트(콘솔 3200·클라이언트 테스트 3201·게이트웨이 8280·샘플 8281·nginx 8088),
  환경 변수 이름, 이미지 이름이 배포 방식 간에 정합함을 확인했고,
  YAML 문법 파싱, 비밀 스캔·옛 명칭 잔존 검사·라이선스 검사를 로컬에서 통과했다.
  옛 명칭 잔존은 저장소 전체(docs/audit.md 포함) 0건이다.
- 재감사 변경을 원격 main 7684fdd로 푸시했고 CI 5개 잡 전체 통과를
  원격에서 직접 확인했다(Android 빌드, ShellCheck, 타입 검사·테스트·
  빌드·스캔, 컨테이너 이미지 빌드, compose 실스택 스모크).
- 최종 실측(2026-12-31): Go 테스트 27개·프론트 테스트 38개 통과,
  실제 Go 게이트웨이+샘플+콘솔+클라이언트 테스트 기동 후 CLI 시나리오
  28/28, 스모크 전체 통과, 설정 변경(업로드 제한 10바이트→413,
  복원→201) 실제 반영 확인, 콘솔 전 화면 캡쳐 82장 넘침·콘솔 오류 0건.
  재감사에서 찾은 결함(SSRF 경합 창, AI 주소 검사 우회, 관리자 쿠키
  업스트림 유출, 메모리 누수, 모바일 표 깨짐, 첫 비밀번호 변경 후
  토큰 미교체 등)을 전부 수정했다.
- 미검증: 사용자 PC full-setup.bat 실제 실행, Android 실기기 실행,
  Kubernetes 실클러스터·Helm 설치·Quadlet systemd 기동, TLS 실적용,
  외부 AI 실호출, 실제 PostgreSQL·Redis 로컬 기동(CI compose가 검증).
