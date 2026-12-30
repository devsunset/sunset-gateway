# SUNSET GATEWAY Kotlin SDK

Android/Kotlin용 단일 파일 클라이언트입니다. `SunsetGatewayClient.kt` 하나를 프로젝트에 복사해 쓰면 됩니다.
패키지는 `dev.sunset.gateway`입니다.

- API 키 인증 (`x-api-key`)
- 세션 발급과 자동 첨부 (`POST /gw/_session`, `x-session-token`)
- 클라이언트 메타 헤더 (`x-client-app`, `x-client-app-version`, `x-client-os`, `x-client-os-version`, `x-client-device`)
- 본문 암호화 AES-256-GCM (계약 형식 `{iv, tag, data}` base64 + `x-sunset-encrypted: aes-256-gcm`)
- 멀티파트 업로드와 파일 다운로드
- 계약 오류 응답 `{error: {code, message}}`를 `SunsetGatewayException`으로 변환

> **검증 상태 안내**: 이 클라이언트는 이 저장소의 개발 환경에 Android/Kotlin 빌드 도구가 없어
> **빌드 검증을 하지 않았습니다.** OkHttp 4.x API와 Android 기본 `org.json` 기준으로 작성했으며,
> 실제 프로젝트에 넣을 때 컴파일과 동작을 한 번 확인해 주세요.

## 의존성

`org.json`은 Android에 기본 포함되어 있어 별도 의존성이 필요 없습니다.
`java.util.Base64`를 쓰므로 **Android API 26 이상**이 필요합니다.

```kotlin
// build.gradle.kts (app 모듈)
dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // 코루틴에서 호출하려면
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}
```

AndroidManifest에 인터넷 권한이 필요합니다.

```xml
<uses-permission android:name="android.permission.INTERNET" />
```

## 사용 예제

모든 메서드는 동기 호출이므로 코루틴 `Dispatchers.IO` 등 백그라운드에서 호출하세요.

```kotlin
import dev.sunset.gateway.SunsetGatewayClient
import dev.sunset.gateway.SunsetGatewayException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

val client = SunsetGatewayClient(
    baseUrl = "https://gateway.example.com",
    apiKey = "발급받은 API 키",
    app = "my-android-app",
    appVersion = "1.0.0",
    osVersion = android.os.Build.VERSION.RELEASE,
    device = android.os.Build.MODEL,
    // 본문 암호화를 쓰는 라우트라면 관리자 콘솔에서 발급한 암호화 키(base64 32바이트)를 넣습니다.
    encryptionKeyBase64 = "base64로 인코딩된 32바이트 키",
)

suspend fun demo(file: File) = withContext(Dispatchers.IO) {
    try {
        // 세션이 필요한 라우트라면 먼저 세션을 발급합니다. 이후 요청에 자동으로 붙습니다.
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

        // 본문 암호화 (라우트에 requireEncryption이 켜져 있을 때)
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
