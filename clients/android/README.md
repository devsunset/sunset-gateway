# SUNSET GATEWAY Android 클라이언트 테스트 앱

단말에서 SUNSET GATEWAY 미들웨어를 직접 눌러 시험하는 테스트 앱입니다.
웹 클라이언트 테스트 앱(`apps/client-test`)과 같은 시나리오를 Android 네이티브
(Kotlin + Jetpack Compose)로 구현했습니다. 모든 호출은 저장소의 Kotlin SDK
(`sdk/kotlin/SunsetGatewayClient.kt`)를 그대로 재사용합니다. 복사본을 두지 않고
Gradle 소스셋이 SDK 파일을 직접 포함하므로, 프로토콜이 바뀌면 앱도 함께 바뀝니다.

- 패키지: `kr.devsunset.sunsetgateway.client`
- 최소 API 26 (SDK가 `java.util.Base64` 사용), compile SDK 37.1 · target SDK 37
- AGP 9.5.3 · Kotlin 2.5.0 · Compose BOM 2026.12.00 · Gradle 9.9.4 (버전 카탈로그 `gradle/libs.versions.toml`)

## 화면

| 화면 | 내용 |
| --- | --- |
| 홈 | 연결 상태(게이트웨이·라우트·세션·로그인), 원클릭 전체 시나리오 15단계와 단계별 실제 결과(상태 코드·ms·상세) |
| 인증 | 게이트웨이 세션 발급(`POST /gw/_session`)·체크·토큰 지우기(자동 재발급 시험), 샘플 로그인/내 정보/로그아웃 |
| 호출 | 에코 호출(암호화 모드 끄기/v2/필드 선택), 같은 본문의 세 방식 비교(전송 크기·소요 시간·복호화 확인) |
| CRUD | 아이템 등록·목록(검색)·수정·삭제 |
| 파일 | 시스템 파일 선택 업로드(진행률 표시), 목록, 다운로드해 기기 다운로드 폴더에 저장, 삭제 |
| 로그 (상단 아이콘) | 모든 교환의 상태 코드·소요 시간·추적 ID(`x-request-id`)·전송 크기·요청/응답 헤더와 본문. 암호화 응답은 전송 형태와 SDK 복호화 후 평문을 함께 표시. 비밀 헤더는 마스킹 |
| 설정 (상단 아이콘) | 게이트웨이 주소, 라우트 slug, 클라이언트 앱 ID, API 키, 암호화 키. 저장 즉시 반영되고 앱을 다시 열어도 유지 |

모든 호출은 `/gw/{slug}/*` 로 나가며 `x-api-key`, `x-session-token`,
`x-client-app`, `x-client-app-version`, `x-client-os`(Android),
`x-client-os-version`, `x-client-device` 헤더가 붙습니다.

## 실행 방법 (Android Studio)

1. 게이트웨이를 먼저 띄웁니다. 저장소 루트에서 `full-setup` 또는 개발 실행으로
   게이트웨이(8280)와 샘플 서비스가 떠 있어야 합니다.
2. Android Studio에서 이 폴더(`clients/android`)를 엽니다. Gradle 동기화가
   끝나면 실행 구성 `app`을 에뮬레이터나 실기기에 실행합니다.
3. 앱 홈에서 **연결 확인**을 누릅니다. 기본 주소는 에뮬레이터용
   `http://10.0.2.2:8280`(호스트 PC의 localhost)입니다.
4. **원클릭 전체 실행**으로 연결 → 세션 → 로그인 → CRUD → 평문/v2/필드 에코 →
   파일 업로드/다운로드 → 삭제 → 로그아웃까지 한 번에 확인합니다.

명령줄 빌드:

```bash
cd clients/android
./gradlew assembleDebug        # 디버그 APK
./gradlew testDebugUnitTest    # SDK 암호화 단위 테스트
```

Gradle Wrapper(`gradlew`, `gradle/wrapper/gradle-wrapper.jar`)가 포함돼 있어
별도 Gradle 설치가 필요 없습니다. JDK 17 이상이 필요합니다(Android Studio 내장 JDK 사용 가능).

## 에뮬레이터 / 실기기 주소

| 환경 | 게이트웨이 주소 |
| --- | --- |
| 에뮬레이터 (기본값) | `http://10.0.2.2:8280` |
| 실기기 (같은 Wi-Fi) | `http://<PC의 LAN IP>:8280` 예: `http://192.168.0.10:8280` |

실기기에서는 PC 방화벽에서 8280 포트를 열고, 게이트웨이가 LAN 인터페이스에
바인딩돼 있어야 합니다. 주소는 앱 설정 화면에서 바꾸며 저장됩니다.
테스트 앱이라 cleartext(http) 트래픽을 허용합니다(`usesCleartextTraffic`).
운영 앱에서는 https만 쓰십시오.

## 데모 기본값 주의

기본 API 키·암호화 키·클라이언트 앱 ID(`demo-web`)·데모 계정(`demo`)은
`apps/gateway/src/config.ts`의 `DEMO_*` 값과 짝을 이루는 **로컬 데모 전용**
기본값입니다. 운영 환경에서는 콘솔에서 발급한 키로 교체하고 데모 클라이언트를
삭제하십시오. 설정 화면에서도 같은 경고를 표시합니다.

## 시나리오 순서 (원클릭 전체 실행)

1. 연결 확인 (`GET /gw/sample/health`)
2. 게이트웨이 세션 발급 (`POST /gw/_session`)
3. 샘플 로그인 (`POST /auth/login`, demo 계정)
4. 내 정보 조회 (`GET /auth/me`)
5. 아이템 등록 (CRUD C)
6. 아이템 목록 조회 (CRUD R)
7. 아이템 수정 (CRUD U)
8. 평문 에코
9. v2 본문 암호화 에코 (요청·응답 모두 암호화, SDK 복호화)
10. 필드 암호화 에코 (`secret`만 `$enc` 치환)
11. 파일 업로드 (생성한 텍스트 파일, 진행률)
12. 파일 다운로드
13. 아이템 삭제 (CRUD D)
14. 파일 삭제
15. 로그아웃

단계가 실패하면 그 단계에 실제 오류(상태 코드·오류 코드·메시지)가 남고,
의존 단계는 사유와 함께 실패로 표시됩니다. 전체 교환 기록은 로그 화면에서
확인할 수 있습니다.

## 구조

```text
clients/android/
  settings.gradle.kts / build.gradle.kts / gradle.properties
  gradle/libs.versions.toml          버전 카탈로그
  gradle/wrapper/                    Gradle 9.9.4 Wrapper
  app/
    build.gradle.kts                 SDK 소스셋 포함 설정 포함
    src/main/AndroidManifest.xml
    src/main/java/kr/devsunset/sunsetgateway/client/
      MainActivity.kt                탭·상단바·스낵바
      TesterViewModel.kt             상태와 모든 게이트웨이 호출
      GatewayCapture.kt              교환 기록·업로드 진행률 인터셉터
      DemoDefaults.kt                로컬 데모 전용 기본값
      ui/Theme.kt, ui/Components.kt  콘솔과 통일한 다크 테마·공통 컴포넌트
      screens/                       홈·인증·호출·CRUD·파일·로그·설정
    src/test/.../CryptoFrameTest.kt  v2 프레임·필드 암호화 단위 테스트
```

## 스크린샷

<!-- TODO: 에뮬레이터 실행 후 홈/전체 시나리오/암호화 비교/로그 화면 캡쳐를 여기에 넣으십시오. -->
<!-- 예: ![홈](docs/screenshots/home.png) -->

| 홈 | 전체 시나리오 | 암호화 비교 | 로그 상세 |
| --- | --- | --- | --- |
| (캡쳐 자리) | (캡쳐 자리) | (캡쳐 자리) | (캡쳐 자리) |
