package kr.devsunset.sunsetgateway.client

import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.sunset.gateway.SunsetGatewayClient
import dev.sunset.gateway.SunsetGatewayException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject

/** 게이트웨이 접속 설정. SharedPreferences에 저장돼 앱을 다시 열어도 유지됩니다. */
data class GatewaySettings(
    val gatewayUrl: String = DemoDefaults.GATEWAY_URL,
    val routeSlug: String = DemoDefaults.ROUTE_SLUG,
    val appId: String = DemoDefaults.APP_ID,
    val apiKey: String = DemoDefaults.API_KEY,
    val encryptionKey: String = DemoDefaults.ENCRYPTION_KEY_BASE64,
)

data class SampleItem(
    val id: String,
    val name: String,
    val description: String,
    val category: String,
    val price: Long,
    val stock: Long,
)

data class SampleFile(
    val id: String,
    val originalName: String,
    val size: Long,
    val mimeType: String,
    val uploadedAt: String,
)

enum class CryptoMode(val label: String) {
    OFF("끄기"),
    V2("v2 본문"),
    FIELD("필드"),
}

data class CryptoRow(
    val mode: CryptoMode,
    val ok: Boolean,
    val status: Int?,
    val requestBytes: Long,
    val responseBytes: Long,
    val durationMs: Long,
    val note: String,
)

enum class StepState { IDLE, RUNNING, PASS, FAIL }

data class ScenarioStep(
    val name: String,
    val state: StepState = StepState.IDLE,
    val detail: String = "",
    val status: Int? = null,
    val durationMs: Long? = null,
)

/**
 * 테스트 앱 상태와 모든 게이트웨이 호출을 맡습니다.
 * 실제 전송·암호화·세션은 저장소 Kotlin SDK([SunsetGatewayClient])가 수행하고,
 * 이 클래스는 SDK에 캡처 인터셉터를 주입해 로그·진행률을 모읍니다.
 */
class TesterViewModel(application: Application) : AndroidViewModel(application) {

    private val prefs = application.getSharedPreferences("gateway-settings", Context.MODE_PRIVATE)

    var settings by mutableStateOf(loadSettings())
        private set

    /** 지금 실행 중인 작업 이름. null이면 대기 상태입니다. */
    var busyLabel by mutableStateOf<String?>(null)
        private set

    var toast by mutableStateOf<String?>(null)
        private set

    var connectionOk by mutableStateOf<Boolean?>(null)
        private set
    var connectionDetail by mutableStateOf("아직 연결을 확인하지 않았습니다.")
        private set

    var sessionToken by mutableStateOf<String?>(null)
        private set
    var sessionExpiresAt by mutableStateOf<String?>(null)
        private set

    var username by mutableStateOf(DemoDefaults.USERNAME)
    var password by mutableStateOf(DemoDefaults.PASSWORD)
    var authToken by mutableStateOf<String?>(null)
        private set
    var authUserLabel by mutableStateOf<String?>(null)
        private set

    val items = mutableStateListOf<SampleItem>()
    var itemsTotal by mutableStateOf(0)
        private set
    var itemSearch by mutableStateOf("")

    val files = mutableStateListOf<SampleFile>()
    var uploadProgress by mutableStateOf<Float?>(null)
        private set
    var uploadLabel by mutableStateOf("")
        private set

    var cryptoMode by mutableStateOf(CryptoMode.V2)
    var cryptoPayload by mutableStateOf(
        "{\n  \"message\": \"게이트웨이 암호화 비교 테스트\",\n  \"secret\": \"주민등록번호 대신 쓰는 비밀값\",\n  \"password\": \"p@ssw0rd-demo\",\n  \"amount\": 125000\n}",
    )
    val cryptoRows = mutableStateListOf<CryptoRow>()
    var cryptoDecoded by mutableStateOf("")
        private set

    var echoMessage by mutableStateOf("안녕하세요, 게이트웨이!")
    var echoResult by mutableStateOf("")
        private set

    val exchanges = mutableStateListOf<Exchange>()
    val steps = mutableStateListOf<ScenarioStep>()
    var scenarioRunning by mutableStateOf(false)
        private set

    @Volatile
    private var currentLabel = "요청"

    private var client: SunsetGatewayClient = buildClient(settings)

    private fun loadSettings(): GatewaySettings = GatewaySettings(
        gatewayUrl = prefs.getString("gatewayUrl", DemoDefaults.GATEWAY_URL) ?: DemoDefaults.GATEWAY_URL,
        routeSlug = prefs.getString("routeSlug", DemoDefaults.ROUTE_SLUG) ?: DemoDefaults.ROUTE_SLUG,
        appId = prefs.getString("appId", DemoDefaults.APP_ID) ?: DemoDefaults.APP_ID,
        apiKey = prefs.getString("apiKey", DemoDefaults.API_KEY) ?: DemoDefaults.API_KEY,
        encryptionKey = prefs.getString("encryptionKey", DemoDefaults.ENCRYPTION_KEY_BASE64)
            ?: DemoDefaults.ENCRYPTION_KEY_BASE64,
    )

    private fun buildClient(value: GatewaySettings): SunsetGatewayClient {
        val http = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .addInterceptor(
                CaptureInterceptor(
                    labelProvider = { currentLabel },
                    onExchange = { exchange ->
                        viewModelScope.launch(Dispatchers.Main) {
                            exchanges.add(0, exchange)
                            while (exchanges.size > 200) exchanges.removeAt(exchanges.lastIndex)
                        }
                    },
                    onUploadProgress = { sent, total ->
                        if (total > 0 && uploadLabel.isNotEmpty()) {
                            viewModelScope.launch(Dispatchers.Main) {
                                uploadProgress = (sent.toFloat() / total).coerceIn(0f, 1f)
                            }
                        }
                    },
                ),
            )
            .build()
        return SunsetGatewayClient(
            baseUrl = value.gatewayUrl.trim(),
            apiKey = value.apiKey.trim(),
            app = value.appId.trim(),
            appVersion = "1.0.0",
            os = "Android",
            osVersion = Build.VERSION.RELEASE,
            device = "${Build.MANUFACTURER} ${Build.MODEL}",
            encryptionKeyBase64 = value.encryptionKey.trim().ifEmpty { null },
            httpClient = http,
            appId = value.appId.trim(),
        ).also { it.sessionToken = sessionToken }
    }

    fun saveSettings(value: GatewaySettings) {
        settings = value
        prefs.edit()
            .putString("gatewayUrl", value.gatewayUrl)
            .putString("routeSlug", value.routeSlug)
            .putString("appId", value.appId)
            .putString("apiKey", value.apiKey)
            .putString("encryptionKey", value.encryptionKey)
            .apply()
        client = buildClient(value)
        connectionOk = null
        connectionDetail = "설정이 바뀌었습니다. 연결을 다시 확인하십시오."
        toast = "설정을 저장했습니다."
    }

    fun resetSettings() = saveSettings(GatewaySettings())

    fun consumeToast() {
        toast = null
    }

    fun clearLog() = exchanges.clear()

    private val route: String get() = settings.routeSlug.trim().ifEmpty { DemoDefaults.ROUTE_SLUG }

    private fun authHeaders(): Map<String, String> =
        authToken?.let { mapOf("authorization" to "Bearer $it") } ?: emptyMap()

    /** 라벨을 붙여 SDK 동기 호출을 IO에서 실행하고, 복호화된 응답을 마지막 로그에 연결합니다. */
    private suspend fun <T> call(label: String, block: (SunsetGatewayClient) -> T): T {
        currentLabel = label
        val result = withContext(Dispatchers.IO) { block(client) }
        if (result is String && result.isNotBlank()) {
            val index = exchanges.indexOfFirst { it.label == label && it.decodedPreview == null }
            if (index >= 0 && exchanges[index].responseBodyPreview.startsWith("(v2 암호화")) {
                exchanges[index] = exchanges[index].copy(decodedPreview = result.take(4000))
            }
        }
        return result
    }

    private fun run(label: String, block: suspend () -> String) {
        if (busyLabel != null) return
        busyLabel = label
        viewModelScope.launch {
            try {
                toast = block()
            } catch (error: Exception) {
                toast = errorText(error)
            } finally {
                busyLabel = null
                uploadProgress = null
                uploadLabel = ""
            }
        }
    }

    private fun errorText(error: Exception): String = when (error) {
        is SunsetGatewayException -> "HTTP ${error.status} · ${error.code} · ${error.message}"
        else -> "${error.javaClass.simpleName}: ${error.message ?: "알 수 없는 오류"}"
    }

    // ---------- 연결 · 세션 · 인증 ----------

    fun checkConnection() = run("연결 확인") {
        val text = call("연결 확인 (/health)") { it.get(route, "/health") }
        val json = JSONObject(text)
        connectionOk = true
        connectionDetail = "${json.optString("service")} · ${json.optString("status")} · " +
            "업타임 ${json.optLong("uptimeSeconds")}초"
        "게이트웨이를 거쳐 샘플 서비스에 닿았습니다."
    }

    fun createSession() = run("세션 발급") {
        val session = call("게이트웨이 세션 발급") { it.createSession() }
        sessionToken = session.sessionToken
        sessionExpiresAt = session.expiresAt
        "세션을 발급받았습니다. 만료 ${session.expiresAt}"
    }

    fun checkSession() = run("세션 체크") {
        if (sessionToken == null) throw IllegalStateException("먼저 세션을 발급받으십시오.")
        call("세션 체크 (/health)") { it.get(route, "/health") }
        "세션이 유효합니다. 만료 ${sessionExpiresAt ?: "-"}"
    }

    fun clearSession() {
        sessionToken = null
        sessionExpiresAt = null
        client.sessionToken = null
        toast = "보관 중인 세션 토큰을 지웠습니다. 다음 호출에서 SDK가 자동 재발급합니다."
    }

    fun login() = run("로그인") {
        val body = JSONObject().put("username", username.trim()).put("password", password)
        val text = call("샘플 로그인") { it.post(route, "/auth/login", body.toString()) }
        val json = JSONObject(text)
        authToken = json.getString("token")
        val user = json.getJSONObject("user")
        authUserLabel = "${user.optString("displayName")} (${user.optString("username")})"
        "로그인했습니다: $authUserLabel"
    }

    fun fetchMe() = run("내 정보 조회") {
        if (authToken == null) throw IllegalStateException("먼저 로그인하십시오.")
        val text = call("내 정보 조회") {
            it.request(route, "/auth/me", "GET", headers = authHeaders())
        }
        val user = JSONObject(text).getJSONObject("user")
        authUserLabel = "${user.optString("displayName")} (${user.optString("username")})"
        "내 정보: $authUserLabel"
    }

    fun logout() = run("로그아웃") {
        call("샘플 로그아웃") {
            it.request(route, "/auth/logout", "POST", bodyJson = "{}", headers = authHeaders())
        }
        authToken = null
        authUserLabel = null
        "로그아웃했습니다."
    }

    // ---------- 에코 · 암호화 ----------

    fun sendEcho() = run("에코 호출") {
        val body = JSONObject()
            .put("message", echoMessage)
            .put("sentFrom", "sunset-gateway-android-client")
            .put("mode", cryptoMode.name.lowercase())
        val text = call("에코 (${cryptoMode.label})") { sdk ->
            when (cryptoMode) {
                CryptoMode.OFF -> sdk.post(route, "/echo", body.toString(), encrypt = false)
                CryptoMode.V2 -> sdk.post(route, "/echo", body.toString(), encrypt = true)
                CryptoMode.FIELD -> sdk.post(
                    route, "/echo", body.toString(),
                    encrypt = false, encryptFields = listOf("message"),
                )
            }
        }
        echoResult = prettyJson(text)
        "에코 응답을 받았습니다. 전송 크기는 로그에서 확인하십시오."
    }

    /** 같은 본문을 끄기/v2/필드 세 방식으로 보내 전송 크기와 시간을 비교합니다. */
    fun compareCrypto() = run("암호화 비교") {
        JSONObject(cryptoPayload) // JSON 형식 먼저 검증
        cryptoRows.clear()
        var decoded = ""
        for (mode in CryptoMode.entries) {
            val label = "암호화 비교 (${mode.label})"
            val startedAt = System.nanoTime()
            try {
                val text = call(label) { sdk ->
                    when (mode) {
                        CryptoMode.OFF -> sdk.post(route, "/echo", cryptoPayload, encrypt = false)
                        CryptoMode.V2 -> sdk.post(route, "/echo", cryptoPayload, encrypt = true)
                        CryptoMode.FIELD -> sdk.post(
                            route, "/echo", cryptoPayload,
                            encrypt = false, encryptFields = listOf("secret", "password"),
                        )
                    }
                }
                decoded = text
                val wire = exchanges.firstOrNull { it.label == label }
                cryptoRows.add(
                    CryptoRow(
                        mode = mode,
                        ok = true,
                        status = wire?.status,
                        requestBytes = wire?.requestBytes ?: 0,
                        responseBytes = wire?.responseBytes ?: 0,
                        durationMs = wire?.durationMs ?: ((System.nanoTime() - startedAt) / 1_000_000),
                        note = when (mode) {
                            CryptoMode.OFF -> "평문 JSON 그대로"
                            CryptoMode.V2 -> "요청·응답 모두 v2 프레임(고정 29바이트)"
                            CryptoMode.FIELD -> "secret·password만 \$enc 치환"
                        },
                    ),
                )
            } catch (error: Exception) {
                cryptoRows.add(
                    CryptoRow(mode, false, (error as? SunsetGatewayException)?.status, 0, 0,
                        (System.nanoTime() - startedAt) / 1_000_000, errorText(error)),
                )
            }
        }
        cryptoDecoded = prettyJson(decoded)
        "세 방식을 모두 보냈습니다. 크기와 시간을 비교하십시오."
    }

    // ---------- CRUD ----------

    fun refreshItems() = run("아이템 목록") {
        val query = mutableMapOf("page" to "1", "pageSize" to "50")
        if (itemSearch.isNotBlank()) query["q"] = itemSearch.trim()
        val text = call("아이템 목록 조회") { it.get(route, "/items", query) }
        val json = JSONObject(text)
        itemsTotal = json.optInt("total", 0)
        val array = json.optJSONArray("items") ?: JSONArray()
        items.clear()
        for (i in 0 until array.length()) items.add(parseItem(array.getJSONObject(i)))
        "아이템 ${items.size}건(전체 ${itemsTotal}건)을 불러왔습니다."
    }

    fun saveItem(editingId: String?, name: String, description: String, category: String, price: Long, stock: Long) =
        run(if (editingId == null) "아이템 등록" else "아이템 수정") {
            val body = JSONObject()
                .put("name", name).put("description", description).put("category", category)
                .put("price", price).put("stock", stock)
            val text = if (editingId == null) {
                call("아이템 등록") { it.post(route, "/items", body.toString()) }
            } else {
                call("아이템 수정") { it.put(route, "/items/$editingId", body.toString()) }
            }
            val saved = parseItem(JSONObject(text))
            refreshItemsInternal()
            if (editingId == null) "등록했습니다: ${saved.name}" else "수정했습니다: ${saved.name}"
        }

    fun deleteItem(item: SampleItem) = run("아이템 삭제") {
        call("아이템 삭제") { it.delete(route, "/items/${item.id}") }
        refreshItemsInternal()
        "삭제했습니다: ${item.name}"
    }

    private suspend fun refreshItemsInternal() {
        val text = call("아이템 목록 조회") { it.get(route, "/items", mapOf("pageSize" to "50")) }
        val json = JSONObject(text)
        itemsTotal = json.optInt("total", 0)
        val array = json.optJSONArray("items") ?: JSONArray()
        items.clear()
        for (i in 0 until array.length()) items.add(parseItem(array.getJSONObject(i)))
    }

    private fun parseItem(json: JSONObject) = SampleItem(
        id = json.optString("id"),
        name = json.optString("name"),
        description = json.optString("description"),
        category = json.optString("category"),
        price = json.optLong("price"),
        stock = json.optLong("stock"),
    )

    // ---------- 파일 ----------

    fun refreshFiles() = run("파일 목록") {
        refreshFilesInternal()
        "파일 ${files.size}건을 불러왔습니다."
    }

    private suspend fun refreshFilesInternal() {
        val text = call("파일 목록 조회") { it.get(route, "/files", mapOf("pageSize" to "50")) }
        val array = JSONObject(text).optJSONArray("items") ?: JSONArray()
        files.clear()
        for (i in 0 until array.length()) {
            val json = array.getJSONObject(i)
            files.add(
                SampleFile(
                    id = json.optString("id"),
                    originalName = json.optString("originalName"),
                    size = json.optLong("size"),
                    mimeType = json.optString("mimeType"),
                    uploadedAt = json.optString("uploadedAt"),
                ),
            )
        }
    }

    fun uploadPickedFile(uri: Uri) = run("파일 업로드") {
        val resolver = getApplication<Application>().contentResolver
        var name = "upload.bin"
        var size = -1L
        resolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIndex >= 0) name = cursor.getString(nameIndex) ?: name
                if (sizeIndex >= 0) size = cursor.getLong(sizeIndex)
            }
        }
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        val bytes = withContext(Dispatchers.IO) {
            resolver.openInputStream(uri)?.use { it.readBytes() }
                ?: throw IllegalStateException("선택한 파일을 열 수 없습니다.")
        }
        uploadLabel = name
        uploadProgress = 0f
        val text = call("파일 업로드 ($name)") { sdk ->
            sdk.uploadBytes(route, "/files", bytes, name, contentType = mime)
        }
        val file = JSONObject(text).getJSONObject("file")
        refreshFilesInternal()
        "업로드했습니다: ${file.optString("originalName")} · ${formatBytes(file.optLong("size"))}" +
            if (size >= 0) "" else ""
    }

    /** 다운로드한 바이트를 돌려줍니다. 저장은 화면의 문서 생성 런처가 맡습니다. */
    suspend fun downloadFile(file: SampleFile): ByteArray {
        busyLabel = "파일 다운로드"
        try {
            val result = call("파일 다운로드 (${file.originalName})") {
                it.download(route, "/files/${file.id}/download")
            }
            toast = "다운로드했습니다: ${result.filename ?: file.originalName} · ${formatBytes(result.bytes.size.toLong())}"
            return result.bytes
        } catch (error: Exception) {
            toast = errorText(error)
            throw error
        } finally {
            busyLabel = null
        }
    }

    /** 다운로드한 파일을 기기 다운로드 폴더(MediaStore)에 저장합니다. */
    fun downloadAndSave(file: SampleFile) = run("파일 다운로드") {
        val bytes = downloadFile(file)
        val resolver = getApplication<Application>().contentResolver
        val values = android.content.ContentValues().apply {
            put(android.provider.MediaStore.Downloads.DISPLAY_NAME, file.originalName)
            put(android.provider.MediaStore.Downloads.MIME_TYPE, file.mimeType)
            put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IllegalStateException("다운로드 폴더에 파일을 만들 수 없습니다.")
        withContext(Dispatchers.IO) {
            resolver.openOutputStream(uri)?.use { it.write(bytes) }
                ?: throw IllegalStateException("저장할 파일을 열 수 없습니다.")
        }
        values.clear()
        values.put(android.provider.MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        "다운로드 폴더에 저장했습니다: ${file.originalName} · ${formatBytes(bytes.size.toLong())}"
    }

    fun deleteFile(file: SampleFile) = run("파일 삭제") {
        call("파일 삭제") { it.delete(route, "/files/${file.id}") }
        refreshFilesInternal()
        "삭제했습니다: ${file.originalName}"
    }

    // ---------- 전체 시나리오 ----------

    fun runAllScenario() {
        if (scenarioRunning || busyLabel != null) return
        scenarioRunning = true
        busyLabel = "전체 시나리오"
        viewModelScope.launch {
            val ctx = mutableMapOf<String, String>()
            val definitions: List<Pair<String, suspend () -> Pair<Int?, String>>> = listOf(
                "연결 확인 (/health)" to {
                    val text = call("전체 시나리오: 연결 확인") { it.get(route, "/health") }
                    connectionOk = true
                    connectionDetail = JSONObject(text).optString("service")
                    200 to JSONObject(text).optString("status")
                },
                "게이트웨이 세션 발급" to {
                    val session = call("전체 시나리오: 세션 발급") { it.createSession() }
                    sessionToken = session.sessionToken
                    sessionExpiresAt = session.expiresAt
                    200 to "만료 ${session.expiresAt}"
                },
                "샘플 로그인 (demo)" to {
                    val body = JSONObject()
                        .put("username", DemoDefaults.USERNAME)
                        .put("password", DemoDefaults.PASSWORD)
                    val text = call("전체 시나리오: 로그인") { it.post(route, "/auth/login", body.toString()) }
                    val json = JSONObject(text)
                    authToken = json.getString("token")
                    val user = json.getJSONObject("user")
                    authUserLabel = "${user.optString("displayName")} (${user.optString("username")})"
                    200 to (authUserLabel ?: "")
                },
                "내 정보 조회 (/auth/me)" to {
                    val text = call("전체 시나리오: 내 정보") {
                        it.request(route, "/auth/me", "GET", headers = authHeaders())
                    }
                    200 to JSONObject(text).getJSONObject("user").optString("username")
                },
                "아이템 등록 (CRUD C)" to {
                    val body = JSONObject()
                        .put("name", "Android 전체 시나리오 아이템")
                        .put("description", "원클릭 전체 시나리오가 만든 아이템입니다.")
                        .put("category", "문서").put("price", 1000).put("stock", 5)
                    val text = call("전체 시나리오: 아이템 등록") { it.post(route, "/items", body.toString()) }
                    val item = parseItem(JSONObject(text))
                    ctx["itemId"] = item.id
                    201 to item.name
                },
                "아이템 목록 조회 (CRUD R)" to {
                    refreshItemsInternal()
                    200 to "전체 ${itemsTotal}건"
                },
                "아이템 수정 (CRUD U)" to {
                    val id = ctx["itemId"] ?: throw IllegalStateException("등록 단계가 먼저 성공해야 합니다.")
                    val body = JSONObject().put("price", 2000).put("stock", 7)
                    val text = call("전체 시나리오: 아이템 수정") { it.put(route, "/items/$id", body.toString()) }
                    val item = parseItem(JSONObject(text))
                    200 to "가격 ${item.price}원 · 재고 ${item.stock}"
                },
                "평문 에코" to {
                    call("전체 시나리오: 평문 에코") {
                        it.post(route, "/echo", """{"hello":"sunset","mode":"plain"}""", encrypt = false)
                    }
                    200 to "평문 왕복"
                },
                "v2 본문 암호화 에코" to {
                    call("전체 시나리오: v2 암호화") {
                        it.post(route, "/echo", """{"hello":"sunset","mode":"v2"}""", encrypt = true)
                    }
                    200 to "요청·응답 v2 암호화 후 SDK 복호화"
                },
                "필드 암호화 에코" to {
                    call("전체 시나리오: 필드 암호화") {
                        it.post(
                            route, "/echo", """{"user":"demo","secret":"필드만 암호화"}""",
                            encrypt = false, encryptFields = listOf("secret"),
                        )
                    }
                    200 to "secret 필드만 \$enc 치환"
                },
                "파일 업로드" to {
                    val content = "SUNSET GATEWAY Android 전체 시나리오 업로드 파일\n${java.time.Instant.now()}\n"
                    uploadLabel = "sunset-scenario.txt"
                    uploadProgress = 0f
                    val text = call("전체 시나리오: 파일 업로드") { sdk ->
                        sdk.uploadBytes(
                            route, "/files", content.toByteArray(Charsets.UTF_8),
                            "sunset-scenario.txt", contentType = "text/plain",
                        )
                    }
                    val file = JSONObject(text).getJSONObject("file")
                    ctx["fileId"] = file.optString("id")
                    201 to "${file.optString("originalName")} · ${formatBytes(file.optLong("size"))}"
                },
                "파일 다운로드" to {
                    val id = ctx["fileId"] ?: throw IllegalStateException("업로드 단계가 먼저 성공해야 합니다.")
                    val result = call("전체 시나리오: 파일 다운로드") {
                        it.download(route, "/files/$id/download")
                    }
                    result.status to "${result.filename ?: "파일"} · ${formatBytes(result.bytes.size.toLong())} 수신"
                },
                "아이템 삭제 (CRUD D)" to {
                    val id = ctx["itemId"] ?: throw IllegalStateException("등록 단계가 먼저 성공해야 합니다.")
                    call("전체 시나리오: 아이템 삭제") { it.delete(route, "/items/$id") }
                    refreshItemsInternal()
                    200 to "삭제 후 전체 ${itemsTotal}건"
                },
                "파일 삭제" to {
                    val id = ctx["fileId"] ?: throw IllegalStateException("업로드 단계가 먼저 성공해야 합니다.")
                    call("전체 시나리오: 파일 삭제") { it.delete(route, "/files/$id") }
                    refreshFilesInternal()
                    200 to "파일 정리 완료"
                },
                "로그아웃" to {
                    call("전체 시나리오: 로그아웃") {
                        it.request(route, "/auth/logout", "POST", bodyJson = "{}", headers = authHeaders())
                    }
                    authToken = null
                    authUserLabel = null
                    200 to "로그아웃 완료"
                },
            )
            steps.clear()
            steps.addAll(definitions.map { ScenarioStep(it.first) })
            var passed = 0
            definitions.forEachIndexed { index, (name, action) ->
                steps[index] = ScenarioStep(name, StepState.RUNNING)
                val startedAt = System.nanoTime()
                try {
                    val (status, detail) = action()
                    steps[index] = ScenarioStep(
                        name, StepState.PASS, detail, status,
                        (System.nanoTime() - startedAt) / 1_000_000,
                    )
                    passed++
                } catch (error: Exception) {
                    steps[index] = ScenarioStep(
                        name, StepState.FAIL, errorText(error),
                        (error as? SunsetGatewayException)?.status,
                        (System.nanoTime() - startedAt) / 1_000_000,
                    )
                }
            }
            toast = "전체 시나리오 완료: $passed/${definitions.size}단계 성공"
            scenarioRunning = false
            busyLabel = null
            uploadProgress = null
            uploadLabel = ""
        }
    }

    companion object {
        fun formatBytes(bytes: Long): String = when {
            bytes < 1024 -> "${bytes}B"
            bytes < 1024 * 1024 -> "%.1fKB".format(bytes / 1024.0)
            else -> "%.2fMB".format(bytes / (1024.0 * 1024))
        }

        fun prettyJson(text: String): String = try {
            when {
                text.trimStart().startsWith("{") -> JSONObject(text).toString(2)
                text.trimStart().startsWith("[") -> JSONArray(text).toString(2)
                else -> text
            }
        } catch (_: Exception) {
            text
        }
    }
}
