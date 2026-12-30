package dev.sunset.gateway

import org.json.JSONObject
import kotlin.system.exitProcess

/**
 * SUNSET GATEWAY 클라이언트 테스트 예제 (Kotlin).
 *
 * [SunsetGatewayClient]로 실제 게이트웨이를 호출해 세션, 로그인, CRUD,
 * 파일 업로드/다운로드, 암호화(끄기/v2/필드), 오류 처리를 한 바퀴
 * 확인하는 예제입니다. 터미널 CLI(`scripts/client-test.mjs`)와 같은
 * 시나리오를 Kotlin 코드로 보여 줍니다.
 *
 * 사용 방법:
 * - Android: `SunsetGatewayClient.kt`와 이 파일을 프로젝트에 복사하고
 *   코루틴 `Dispatchers.IO` 등 백그라운드에서 [ClientTestExample.runAll]을
 *   호출하십시오. 모든 SDK 메서드는 동기 호출입니다.
 * - JVM: OkHttp와 org.json 의존성을 넣고 `main`을 실행하십시오.
 *   환경 변수 `SUNSET_GATEWAY_URL`, `SUNSET_API_KEY`,
 *   `SUNSET_ENCRYPTION_KEY`, `SUNSET_APP_ID`로 접속 정보를 바꿀 수 있고,
 *   로컬 주소에서는 데모 키가 기본값입니다.
 *
 * 주의: SDK 본체(`SunsetGatewayClient.kt`)는 Android 클라이언트 테스트
 * 앱에 포함돼 CI의 Android 빌드로 컴파일이 검증되지만, 이 예제 파일은
 * 빌드에 포함되지 않습니다. 실제 프로젝트에 넣을 때 한 번 컴파일과
 * 동작을 확인해 주세요.
 */

/** 단계 하나의 실행 결과. */
data class ClientTestStepResult(
    val name: String,
    val ok: Boolean,
    val durationMs: Long,
    val detail: String,
)

class ClientTestExample(
    private val client: SunsetGatewayClient,
    private val route: String = "sample",
    private val username: String = "demo",
    private val password: String = "demo1234",
    /** 잘못된 키 오류 케이스 확인용으로 같은 주소의 클라이언트를 만들 때 씁니다. */
    private val baseUrl: String,
    private val appId: String = "demo-web",
) {
    private val results = mutableListOf<ClientTestStepResult>()

    /** 전체 시나리오를 순서대로 실행하고 단계별 결과를 반환합니다. */
    fun runAll(): List<ClientTestStepResult> {
        var loginToken: String? = null
        var itemId: String? = null
        var fileId: String? = null
        val runId = System.currentTimeMillis().toString(16)
        val fileContent = "SUNSET GATEWAY 클라이언트 테스트 파일\n실행 ID: $runId\n"
            .repeat(20).toByteArray(Charsets.UTF_8)

        step("세션 발급") {
            val session = client.createSession()
            check(session.sessionToken.isNotEmpty()) { "세션 토큰이 비어 있습니다." }
            "만료 ${session.expiresAt}"
        }
        step("샘플 로그인") {
            val result = client.postJson(
                route,
                "/auth/login",
                JSONObject().put("username", username).put("password", password),
            )
            loginToken = result.getString("token")
            check(result.getJSONObject("user").getString("username") == username) {
                "로그인 사용자 정보가 다릅니다."
            }
            "${result.getJSONObject("user").optString("displayName", username)} 로그인"
        }
        step("내 정보 조회") {
            val token = loginToken ?: error("앞 단계 로그인이 실패해 토큰이 없습니다.")
            val me = JSONObject(
                client.request(
                    route,
                    "/auth/me",
                    headers = mapOf("Authorization" to "Bearer $token"),
                ),
            )
            check(me.getJSONObject("user").getString("username") == username) {
                "내 정보 사용자 이름이 다릅니다."
            }
            me.getJSONObject("user").optString("displayName", username)
        }
        step("아이템 생성") {
            val item = client.postJson(
                route,
                "/items",
                JSONObject()
                    .put("name", "Kotlin 테스트 아이템 $runId")
                    .put("description", "ClientTestExample.kt가 만든 임시 아이템입니다.")
                    .put("category", "client-test")
                    .put("price", 1000)
                    .put("stock", 3),
            )
            itemId = item.getString("id")
            "id=${item.getString("id")}"
        }
        step("아이템 조회·수정") {
            val id = itemId ?: error("앞 단계 생성이 실패해 ID가 없습니다.")
            val item = client.getJson(route, "/items/$id")
            check(item.getInt("price") == 1000) { "조회한 아이템 값이 다릅니다." }
            val updated = JSONObject(
                client.put(route, "/items/$id", JSONObject().put("price", 2000).toString()),
            )
            check(updated.getInt("price") == 2000) { "수정된 값이 반영되지 않았습니다." }
            "price 1000→2000"
        }
        step("아이템 삭제") {
            val id = itemId ?: error("앞 단계 생성이 실패해 ID가 없습니다.")
            val result = JSONObject(client.delete(route, "/items/$id"))
            check(result.optBoolean("ok")) { "삭제 응답이 ok가 아닙니다." }
            expectStatus(404) { client.get(route, "/items/$id") }
            "삭제 후 조회 404 확인"
        }
        step("파일 업로드") {
            val result = JSONObject(
                client.uploadBytes(
                    route,
                    "/files",
                    fileContent,
                    filename = "client-test-$runId.txt",
                    contentType = "text/plain",
                ),
            )
            val file = result.getJSONObject("file")
            fileId = file.getString("id")
            check(file.getLong("size") == fileContent.size.toLong()) {
                "업로드 크기가 다릅니다: 보낸 ${fileContent.size}바이트, 서버 ${file.getLong("size")}바이트"
            }
            "${file.getString("originalName")} ${fileContent.size}바이트"
        }
        step("파일 다운로드·내용 일치") {
            val id = fileId ?: error("앞 단계 업로드가 실패해 파일 ID가 없습니다.")
            val download = client.download(route, "/files/$id/download")
            check(download.bytes.contentEquals(fileContent)) {
                "다운로드 내용이 업로드와 다릅니다."
            }
            "파일명 ${download.filename ?: "-"}, ${download.bytes.size}바이트 일치"
        }
        step("파일 삭제") {
            val id = fileId ?: error("앞 단계 업로드가 실패해 파일 ID가 없습니다.")
            val result = JSONObject(client.delete(route, "/files/$id"))
            check(result.optBoolean("ok")) { "삭제 응답이 ok가 아닙니다." }
            "삭제 완료"
        }
        step("암호화 비교 (끄기/v2/필드)") {
            // 1KB를 넘겨 gzip 자동 압축(AUTO)이 걸리는 크기로 비교합니다.
            val payload = JSONObject()
                .put("username", username)
                .put("password", password)
                .put("memo", "선셋 게이트웨이 암호화 비교용 본문입니다. ".repeat(40))
            val plainBytes = payload.toString().toByteArray(Charsets.UTF_8).size
            val v2GzipBytes = client.encryptFrameV2(payload.toString(), route).frame.size
            val v2Bytes = client.encryptFrameV2(
                payload.toString(),
                route,
                SunsetCompress.NEVER,
            ).frame.size
            val fieldBytes = client.encryptFields(payload, listOf("password"), route)
                .first.toString().toByteArray(Charsets.UTF_8).size

            // 실제 호출로 게이트웨이가 복호화한 본문이 업스트림에 닿는지 확인합니다.
            val plainEcho = client.postJson(route, "/echo", payload)
            check(plainEcho.getJSONObject("body").getString("password") == password) {
                "평문 본문이 업스트림에 그대로 닿지 않았습니다."
            }
            val v2Echo = client.postJson(route, "/echo", payload, encrypt = true)
            check(v2Echo.getJSONObject("body").getString("password") == password) {
                "v2 복호화 본문이 업스트림에 그대로 닿지 않았습니다."
            }
            val fieldEcho = client.postJson(
                route,
                "/echo",
                payload,
                encryptFields = listOf("password"),
            )
            check(fieldEcho.getJSONObject("body").getString("password") == password) {
                "필드 복호화 본문이 업스트림에 그대로 닿지 않았습니다."
            }
            "평문 ${plainBytes}B, v2+gzip ${v2GzipBytes}B, v2 ${v2Bytes}B(+29B), 필드 ${fieldBytes}B"
        }
        step("잘못된 API 키 401") {
            val badClient = SunsetGatewayClient(
                baseUrl = baseUrl,
                apiKey = "sg_wrong_key_for_client_test",
                app = appId,
                appId = appId,
            )
            val error = expectStatus(401) { badClient.get(route, "/items") }
            "기대대로 401 [${error.code}] ${error.message}"
        }
        step("로그아웃") {
            val token = loginToken ?: error("앞 단계 로그인이 실패해 토큰이 없습니다.")
            val result = JSONObject(
                client.request(
                    route,
                    "/auth/logout",
                    method = "POST",
                    headers = mapOf("Authorization" to "Bearer $token"),
                ),
            )
            check(result.optBoolean("ok")) { "로그아웃 응답이 ok가 아닙니다." }
            val error = expectStatus(401) {
                client.request(
                    route,
                    "/auth/me",
                    headers = mapOf("Authorization" to "Bearer $token"),
                )
            }
            "로그아웃 후 내 정보 401 [${error.code}] 확인"
        }

        val passed = results.count { it.ok }
        println("결과: $passed/${results.size} 통과")
        return results.toList()
    }

    /** 단계를 실행해 통과/실패와 소요 시간을 출력하고 기록합니다. */
    private fun step(name: String, block: () -> String) {
        val started = System.nanoTime()
        try {
            val detail = block()
            val durationMs = (System.nanoTime() - started) / 1_000_000
            results += ClientTestStepResult(name, true, durationMs, detail)
            println("✓ 통과  $name  ${durationMs}ms  $detail")
        } catch (error: SunsetGatewayException) {
            val durationMs = (System.nanoTime() - started) / 1_000_000
            val detail = "HTTP ${error.status} [${error.code}] ${error.message}"
            results += ClientTestStepResult(name, false, durationMs, detail)
            println("✗ 실패  $name  ${durationMs}ms  $detail")
        } catch (error: Exception) {
            val durationMs = (System.nanoTime() - started) / 1_000_000
            val detail = error.message ?: error.javaClass.simpleName
            results += ClientTestStepResult(name, false, durationMs, detail)
            println("✗ 실패  $name  ${durationMs}ms  $detail")
        }
    }

    /** 오류가 기대 상태 코드로 오는지 확인합니다. 정상 응답이면 실패입니다. */
    private fun expectStatus(expectedStatus: Int, block: () -> Unit): SunsetGatewayException {
        try {
            block()
        } catch (error: SunsetGatewayException) {
            check(error.status == expectedStatus) {
                "HTTP $expectedStatus 를 기대했지만 ${error.status} [${error.code}] ${error.message}"
            }
            return error
        }
        error("HTTP $expectedStatus 오류를 기대했지만 성공 응답이 왔습니다.")
    }
}

/**
 * JVM에서 바로 실행하는 진입점입니다.
 * 로컬 주소에서는 데모 키가 기본값이고, 원격 주소에서는 환경 변수로
 * 발급받은 키를 지정해야 합니다. 실패한 단계가 있으면 종료 코드 1입니다.
 */
fun main() {
    val baseUrl = System.getenv("SUNSET_GATEWAY_URL") ?: "http://localhost:8280"
    val isLoopback = baseUrl.contains("://localhost") || baseUrl.contains("://127.0.0.1")
    val apiKey = System.getenv("SUNSET_API_KEY")
        ?: if (isLoopback) "sg_demo_local_only_change_me" else null
    val encryptionKey = System.getenv("SUNSET_ENCRYPTION_KEY")
        ?: if (isLoopback) {
            // 로컬 데모 전용 암호화 키(32바이트 ASCII의 base64)입니다.
            java.util.Base64.getEncoder()
                .encodeToString("0123456789abcdef0123456789abcdef".toByteArray(Charsets.UTF_8))
        } else {
            null
        }
    val appId = System.getenv("SUNSET_APP_ID") ?: "demo-web"
    if (apiKey == null) {
        System.err.println("원격 게이트웨이에는 SUNSET_API_KEY 환경 변수가 필요합니다.")
        exitProcess(2)
    }
    if (isLoopback) {
        println("로컬 데모 키를 기본값으로 씁니다. 운영에서는 콘솔에서 발급한 키를 지정하십시오.")
    }
    val client = SunsetGatewayClient(
        baseUrl = baseUrl,
        apiKey = apiKey,
        app = appId,
        appId = appId,
        appVersion = "client-test-example",
        encryptionKeyBase64 = encryptionKey,
        timeoutMs = 10_000,
    )
    val results = ClientTestExample(
        client = client,
        baseUrl = baseUrl,
        appId = appId,
    ).runAll()
    if (results.any { !it.ok }) exitProcess(1)
}
