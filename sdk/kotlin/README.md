# SUNSET GATEWAY Kotlin SDK

Android/Kotlin용 단일 파일 클라이언트입니다. `SunsetGatewayClient.kt` 하나를 프로젝트에 복사해 쓰면 됩니다.
패키지는 `dev.sunset.gateway`입니다.
전체 흐름을 한 바퀴 확인하는 클라이언트 테스트 예제는 `ClientTestExample.kt`에 있습니다.

- API 키 인증 (`x-api-key`)
- 세션 발급·자동 재사용 (`POST /gw/_session`, `x-session-token`), 만료 시 1회 재발급 재시도
- 클라이언트 메타 헤더 (`x-client-app`, `x-client-app-version`, `x-client-os`, `x-client-os-version`, `x-client-device`)
- 본문 암호화 v2 경량 바이너리 프레이밍 (AES-256-GCM) + 응답 복호화 + gzip 압축
- 민감 필드만 암호화하는 필드 암호화 (`encryptFields`)
- 멀티파트 업로드와 파일 다운로드
- 계약 오류 응답 `{error: {code, message}}`를 `SunsetGatewayException`으로 변환

> **검증 상태 안내**: SDK 본체(`SunsetGatewayClient.kt`)는 Android 클라이언트 테스트 앱
> (`clients/android`)의 Gradle 소스셋에 포함돼 CI의 Android 빌드(단위 테스트·디버그 APK)로
> 컴파일이 검증됩니다. 다만 `ClientTestExample.kt` 예제는 빌드에 포함되지 않으므로,
> 실제 프로젝트에 넣을 때 컴파일과 동작을 한 번 확인해 주세요.
> OkHttp 5.5.1과 Android 기본 `org.json` 기준으로 작성했습니다.

## 왜 경량화했나 (실측)

기존 v1은 `{iv, tag, data}` base64 JSON 봉투라 본문이 1KB일 때 약 **+39.9%**
커졌고, 1MB에서는 base64 인코딩(14.7ms)이 암호화 자체(2.3ms)의 약 6배였습니다.
모바일에서는 이 봉투가 데이터·배터리 부담의 핵심이라 v2에서 없앴고,
키(`SecretKeySpec`)도 요청마다 만들지 않고 인스턴스에 캐시해 재사용합니다.

| 항목 | v1 (base64 JSON) | v2 (바이너리) |
| --- | --- | --- |
| 오버헤드 | 평문의 약 +33% + 봉투 | **평문 + 29바이트 고정** |
| 1KB 본문 | 약 1,399바이트 | 1,053바이트 |
| 1MB 인코딩 | 약 14.7ms | 없음 (바이너리 그대로) |

## v2 형식

- 요청 헤더: `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`
- 본문: `[0x02][nonce 12바이트][ciphertext + GCM 태그 16바이트]`, AES-256-GCM
- AAD: `sunset-gateway/v2|{routeSlug}|{clientAppId}` — 라우트와 앱이 다르면 복호화가 거부됩니다.
- 응답 암호화를 원하면 SDK가 `x-sunset-encrypt-response: v2`를 보내고(기본 켜짐,
  `encryptResponse = false`로 끔), 응답 헤더가 `x-sunset-encrypted: v2`이면 같은 키로
  복호화합니다. 응답 AAD는 `sunset-gateway/v2-response|{routeSlug}|{clientAppId}`입니다.
- 압축: `compress = SunsetCompress.AUTO`(기본)면 본문 1KB 이상일 때 gzip 후 암호화하고
  `x-sunset-content-encoding: gzip` 헤더를 붙입니다. `ALWAYS`는 항상, `NEVER`는 압축하지 않습니다.

## TLS가 기본, 본문 암호화는 선택 옵션인 이유

전송 구간 보호는 **TLS(HTTPS)가 기본 전제**입니다. 본문 암호화는 TLS를 대체하는
것이 아니라, 게이트웨이 앞단(프록시·로그·캐시 등)에 평문이 남지 않게 하거나
라우트 정책상 본문 자체를 봉인해야 할 때 켜는 **선택 옵션**입니다. 그래서
암호화하지 않는 라우트는 평문 JSON 그대로 가고, 필요한 라우트만 `encrypt = true`
(또는 클라이언트 `encryptByDefault`)로 켭니다. 운영 환경에서는 게이트웨이를
반드시 HTTPS 뒤에 두십시오.

## 키 발급·교체

1. 관리자 콘솔에서 클라이언트를 등록하고 암호화 키를 **한 번 발급**받습니다.
2. 발급받은 base64 32바이트 키를 SDK 옵션 `encryptionKeyBase64`에 넣으면 끝입니다.
   앱 ID(`appId`, 기본값은 `app`과 동일)가 콘솔 등록값과 같아야 합니다.
3. 키를 교체(로테이션)할 때는 콘솔에서 새 키를 발급해
   `client.setEncryptionKey(newKey)`를 호출하거나 앱 설정을 바꿔 재배포합니다.

키를 앱에 넣는 방식이므로, 키가 유출되면 콘솔에서 폐기·재발급해야 합니다.
민감도가 높은 앱은 키를 서버에서 내려받는 구조를 별도로 검토하십시오.

## 의존성

`org.json`은 Android에 기본 포함되어 있어 별도 의존성이 필요 없습니다.
`java.util.Base64`를 쓰므로 **Android API 26 이상**이 필요합니다.

```kotlin
// build.gradle.kts (app 모듈)
dependencies {
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    // 코루틴에서 호출하려면
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
```

AndroidManifest에 인터넷 권한이 필요합니다.

```xml
<uses-permission android:name="android.permission.INTERNET" />
```

## 사용 예제

모든 메서드는 동기 호출이므로 코루틴 `Dispatchers.IO` 등 백그라운드에서 호출하세요.

```kotlin
import dev.sunset.gateway.SunsetCompress
import dev.sunset.gateway.SunsetGatewayClient
import dev.sunset.gateway.SunsetGatewayException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

val client = SunsetGatewayClient(
    baseUrl = "https://gateway.example.com",
    apiKey = "발급받은 API 키",
    app = "my-android-app", // appId 기본값도 이 값입니다. 콘솔 등록 앱 ID와 맞추십시오.
    appVersion = "1.0.0",
    osVersion = android.os.Build.VERSION.RELEASE,
    device = android.os.Build.MODEL,
    // 본문 암호화를 쓰는 라우트라면 콘솔에서 발급한 암호화 키(base64 32바이트)를 넣습니다.
    encryptionKeyBase64 = "base64로 인코딩된 32바이트 키",
    // encryptByDefault = true,          // 모든 본문을 기본 암호화하려면
    // compress = SunsetCompress.AUTO,   // 기본값. 1KB 이상이면 gzip 후 암호화
    // encryptResponse = true,           // 기본값. 응답도 v2로 받아 복호화
    // timeoutMs = 10_000,               // 요청 타임아웃
)

suspend fun demo(file: File) = withContext(Dispatchers.IO) {
    try {
        // 세션이 필요한 라우트라면 먼저 세션을 발급합니다. 이후 요청에 자동으로 붙고,
        // 만료 응답(SESSION_INVALID)을 받으면 한 번만 재발급해 재시도합니다.
        client.createSession()

        // route는 라우트 슬러그, path는 업스트림 경로입니다. (GET /gw/sample/items)
        val items = client.getJson("sample", "/items", mapOf("q" to "SDK", "page" to "1"))

        // 생성·수정·삭제
        val created = client.postJson(
            "sample",
            "/items",
            JSONObject().put("name", "새 아이템").put("price", 1000).put("stock", 5),
        )
        client.put("sample", "/items/${created.getString("id")}", JSONObject().put("price", 2000).toString())
        client.delete("sample", "/items/${created.getString("id")}")

        // 본문 전체 암호화 (라우트에 requireEncryption이 켜져 있을 때). 응답도 v2로 복호화됩니다.
        val login = client.postJson(
            "sample",
            "/auth/login",
            JSONObject().put("username", "demo").put("password", "demo1234"),
            encrypt = true,
        )

        // 파일 업로드 / 다운로드
        val uploaded = JSONObject(client.upload("sample", "/files", file, contentType = "text/plain"))
        val fileId = uploaded.getJSONObject("file").getString("id")
        val download = client.download("sample", "/files/$fileId/download")
        // download.bytes, download.filename 사용
    } catch (error: SunsetGatewayException) {
        // error.status, error.code, error.message
    }
}
```

## 클라이언트 테스트 예제

`ClientTestExample.kt`는 터미널 CLI(`scripts/client-test.mjs`)와 같은
시나리오를 Kotlin 코드로 실행하는 예제입니다.
세션 발급, 샘플 로그인/내 정보, CRUD 한 바퀴, 파일 업로드/다운로드
내용 일치 확인, 암호화 끄기/v2/필드 전송 바이트 비교,
잘못된 API 키 401 같은 오류 처리, 로그아웃까지 단계별 통과/실패와
소요 시간을 출력합니다.

Android에서는 두 파일을 복사한 뒤 백그라운드에서 호출합니다.

```kotlin
import dev.sunset.gateway.ClientTestExample
import dev.sunset.gateway.SunsetGatewayClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

suspend fun runClientTest() = withContext(Dispatchers.IO) {
    val baseUrl = "https://gateway.example.com"
    val client = SunsetGatewayClient(
        baseUrl = baseUrl,
        apiKey = "발급받은 API 키",
        app = "my-android-app",
        encryptionKeyBase64 = "base64로 인코딩된 32바이트 키",
    )
    val results = ClientTestExample(
        client = client,
        baseUrl = baseUrl,
        appId = "my-android-app",
    ).runAll()
    val failed = results.filter { !it.ok }
    // failed가 비어 있으면 전체 통과입니다.
}
```

JVM에서는 OkHttp와 org.json 의존성을 넣고 `main`을 실행하면 됩니다.
접속 정보는 환경 변수 `SUNSET_GATEWAY_URL`, `SUNSET_API_KEY`,
`SUNSET_ENCRYPTION_KEY`, `SUNSET_APP_ID`로 바꿀 수 있고,
로컬 주소(`localhost`)에서는 데모 키가 기본값입니다.
실패한 단계가 있으면 종료 코드 1로 끝납니다.

```bash
# 예시: 로컬 게이트웨이(8280)가 떠 있을 때
SUNSET_GATEWAY_URL=http://localhost:8280 ./gradlew run
```

> 이 예제는 빌드에 포함되지 않아 **컴파일 검증을 하지 않았습니다.**
> SDK 본체는 CI의 Android 빌드로 검증되지만, 예제는 SDK 공개 메서드
> 시그니처에 맞춰 작성했으니 실제 프로젝트에 넣을 때 컴파일과 동작을
> 한 번 확인해 주세요.
> 전체 테스트 도구 설명은 [docs/client-test.md](../../docs/client-test.md)를
> 참고하십시오.

## 필드 암호화 (경량 선택지)

본문 전체를 암호화할 필요가 없고 비밀번호·주민번호 같은 **민감 필드만** 가리면
되는 경우의 경량 선택지입니다. 지정한 필드만 `{"$enc": "<base64url v2 프레임>"}`으로
바뀌고 나머지는 평문 JSON으로 나가며, `x-sunset-encrypted-fields` 헤더에
암호화된 경로 목록이 실립니다. 게이트웨이는 그 필드만 복호화해 업스트림에 넘깁니다.

```kotlin
client.postJson(
    "sample",
    "/auth/login",
    JSONObject()
        .put("username", "demo")
        .put("password", "demo1234")
        .put("profile", JSONObject().put("ssn", "123-45")),
    encryptFields = listOf("password", "profile.ssn"),
)
// 전송 본문: {"username":"demo","password":{"$enc":"..."},"profile":{"ssn":{"$enc":"..."}}}
// 헤더: x-sunset-encrypted-fields: password,profile.ssn
```

값은 JSON으로 직렬화해 암호화하므로 타입이 그대로 복원됩니다. 없는 경로는 건너뜁니다.
`encrypt`(전체)와 `encryptFields`(필드만)는 함께 쓸 수 없습니다.

v1 `encryptBody`(base64 JSON 봉투)는 호환용으로만 남겼고 deprecated입니다.
새 코드는 v2를 쓰십시오.
