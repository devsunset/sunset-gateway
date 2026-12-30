package dev.sunset.gateway

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

/**
 * SUNSET GATEWAY Android/Kotlin 클라이언트.
 *
 * 단일 파일로 복사해 쓰는 SDK입니다. OkHttp와 org.json(Android 기본 포함)만 사용합니다.
 * 모든 호출은 게이트웨이의 `/gw/{slug}/...` 경로로 나갑니다.
 * route는 관리자 콘솔에 등록한 라우트 슬러그, path는 업스트림 경로입니다.
 *
 * 본문 암호화 기본 형식은 경량 바이너리 프레이밍 v2입니다.
 * - 헤더: `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`
 * - 본문: `[0x02][nonce 12바이트][ciphertext + GCM 태그 16바이트]`
 * - AAD: 요청 `sunset-gateway/v2|{routeSlug}|{clientAppId}`,
 *        응답 `sunset-gateway/v2-response|{routeSlug}|{clientAppId}`
 * base64 JSON 봉투(v1)는 1KB 본문에서 약 +39.9% 커져 v2로 대체했습니다.
 * 암호화 키(SecretKeySpec)는 인스턴스에 캐시해 재사용하고, 세션 토큰도
 * 보관해 재사용하며 만료 시 한 번만 재발급해 재시도합니다.
 *
 * 주의: 모든 메서드는 동기 호출이므로 메인 스레드에서 직접 부르지 말고
 * 코루틴(Dispatchers.IO)이나 백그라운드 스레드에서 호출하세요.
 * java.util.Base64를 쓰므로 Android API 26 이상이 필요합니다.
 */

/** 게이트웨이 또는 업스트림 오류 응답. 계약 형식 `{error: {code, message}}`를 해석합니다. */
class SunsetGatewayException(
    val status: Int,
    val code: String,
    message: String,
    val body: String? = null,
) : IOException(message)

/** 세션 발급 결과. */
data class SunsetSession(val sessionToken: String, val expiresAt: String)

/** 다운로드 결과. */
data class SunsetDownload(
    val bytes: ByteArray,
    val filename: String?,
    val contentType: String?,
    val status: Int,
)

/** 압축 정책. AUTO(기본)는 평문 1KB 이상일 때만 gzip 후 암호화합니다. */
enum class SunsetCompress { AUTO, ALWAYS, NEVER }

/** v2 암호화 결과. compressed가 true면 `x-sunset-content-encoding: gzip` 헤더가 필요합니다. */
data class SunsetEncryptedFrame(val frame: ByteArray, val compressed: Boolean)

class SunsetGatewayClient(
    baseUrl: String,
    private val apiKey: String,
    private val app: String? = null,
    private val appVersion: String? = null,
    private val os: String? = "Android",
    private val osVersion: String? = null,
    private val device: String? = null,
    /** 본문 암호화 키(base64 32바이트). encrypt 사용 시 필요합니다. */
    encryptionKeyBase64: String? = null,
    /** 모든 요청 본문을 기본으로 암호화할지 여부. */
    private val encryptByDefault: Boolean = false,
    httpClient: OkHttpClient = OkHttpClient(),
    /**
     * AAD에 들어가는 클라이언트 앱 ID. 기본값은 [app]과 같습니다.
     * 콘솔에 등록한 클라이언트 앱 ID와 같아야 게이트웨이가 복호화할 수 있습니다.
     */
    appId: String? = null,
    /** 암호화 요청 시 응답도 v2로 암호화해 달라고 요청할지 여부(기본 true). */
    private val encryptResponse: Boolean = true,
    /** 압축 정책. 기본 AUTO는 본문 1KB 이상일 때만 gzip 후 암호화합니다. */
    private val compress: SunsetCompress = SunsetCompress.AUTO,
    /** 요청 타임아웃(ms). null이면 httpClient 설정을 그대로 씁니다. */
    timeoutMs: Long? = null,
) {
    private val baseUrl: String = baseUrl.trimEnd('/')
    private val clientAppId: String = appId ?: app ?: ""
    private val httpClient: OkHttpClient =
        if (timeoutMs != null) {
            httpClient.newBuilder().callTimeout(timeoutMs, TimeUnit.MILLISECONDS).build()
        } else {
            httpClient
        }
    private val secureRandom = SecureRandom()

    /** 현재 보관 중인 세션 토큰. createSession()이 채웁니다. */
    @Volatile
    var sessionToken: String? = null

    @Volatile
    private var encryptionKeyBase64: String? = encryptionKeyBase64

    /** 캐시된 키. 요청마다 SecretKeySpec을 다시 만들지 않습니다. */
    @Volatile
    private var cachedKeySpec: SecretKeySpec? = null

    /**
     * 암호화 키를 교체합니다(키 로테이션). 캐시를 버리고 다음 암호화 요청에서
     * 새 키를 한 번만 다시 만듭니다. null을 주면 키를 제거합니다.
     */
    @Synchronized
    fun setEncryptionKey(keyBase64: String?) {
        encryptionKeyBase64 = keyBase64
        cachedKeySpec = null
    }

    @Synchronized
    private fun keySpec(): SecretKeySpec {
        cachedKeySpec?.let { return it }
        val keyBase64 = encryptionKeyBase64
            ?: throw IllegalStateException("본문 암호화를 쓰려면 encryptionKeyBase64를 설정해야 합니다.")
        val keyBytes = Base64.getDecoder().decode(keyBase64)
        require(keyBytes.size == 32) { "암호화 키는 32바이트여야 합니다. 현재 ${keyBytes.size}바이트입니다." }
        val spec = SecretKeySpec(keyBytes, "AES")
        cachedKeySpec = spec
        return spec
    }

    private fun Request.Builder.withClientHeaders(): Request.Builder {
        header("x-api-key", apiKey)
        sessionToken?.let { header("x-session-token", it) }
        app?.let { header("x-client-app", it) }
        appVersion?.let { header("x-client-app-version", it) }
        os?.let { header("x-client-os", it) }
        osVersion?.let { header("x-client-os-version", it) }
        device?.let { header("x-client-device", it) }
        return this
    }

    private fun buildUrl(route: String, path: String, query: Map<String, String> = emptyMap()): String {
        val cleanRoute = route.trim('/')
        val cleanPath = if (path.startsWith("/")) path else "/$path"
        val builder = StringBuilder("$baseUrl/gw/$cleanRoute$cleanPath")
        if (query.isNotEmpty()) {
            builder.append('?')
            builder.append(
                query.entries.joinToString("&") { (key, value) ->
                    "${URLEncoder.encode(key, "UTF-8")}=${URLEncoder.encode(value, "UTF-8")}"
                },
            )
        }
        return builder.toString()
    }

    private class RawResponse(val code: Int, val headers: Headers, val bytes: ByteArray) {
        val isSuccessful: Boolean get() = code in 200..299
    }

    private fun executeRaw(request: Request): RawResponse {
        httpClient.newCall(request).execute().use { response ->
            // OkHttp 5부터 Response.body는 non-null이라 safe-call이 필요 없습니다.
            return RawResponse(response.code, response.headers, response.body.bytes())
        }
    }

    /**
     * 세션 만료/미보유(401 SESSION_INVALID·SESSION_REQUIRED)면 세션을 한 번
     * 재발급하고 같은 요청을 한 번만 재시도합니다. 그 외 오류는 그대로 반환합니다.
     */
    private fun executeWithSessionRetry(makeRequest: () -> Request): RawResponse {
        val response = executeRaw(makeRequest())
        if (response.code != 401 || response.headers.get("x-sunset-encrypted") == "v2") return response
        val code = try {
            JSONObject(String(response.bytes, Charsets.UTF_8)).optJSONObject("error")?.optString("code")
        } catch (_: Exception) {
            null
        }
        if (code != "SESSION_INVALID" && code != "SESSION_REQUIRED") return response
        createSession()
        return executeRaw(makeRequest())
    }

    /**
     * 응답 본문을 문자열로 해석합니다. `x-sunset-encrypted: v2`면 같은 키로
     * 복호화하고(응답 AAD 사용), `x-sunset-content-encoding: gzip`이면 해제까지 합니다.
     */
    private fun decodeText(raw: RawResponse, routeSlug: String?): String {
        if (raw.headers.get("x-sunset-encrypted") == "v2") {
            if (encryptionKeyBase64 == null) {
                throw SunsetGatewayException(
                    raw.code,
                    "ENCRYPTION_KEY_REQUIRED",
                    "암호화된 응답을 받았지만 encryptionKeyBase64가 설정되지 않았습니다.",
                )
            }
            return try {
                decryptFrameV2(
                    raw.bytes,
                    routeSlug ?: "",
                    response = true,
                    compressed = raw.headers.get("x-sunset-content-encoding") == "gzip",
                )
            } catch (error: Exception) {
                throw SunsetGatewayException(
                    raw.code,
                    "DECRYPTION_FAILED",
                    "암호화된 응답을 복호화하지 못했습니다. 키와 appId, 라우트 슬러그를 확인하십시오.",
                    error.message,
                )
            }
        }
        if (raw.headers.get("x-sunset-content-encoding") == "gzip" && raw.bytes.isNotEmpty()) {
            return String(gzipDecompress(raw.bytes), Charsets.UTF_8)
        }
        return String(raw.bytes, Charsets.UTF_8)
    }

    private fun execute(makeRequest: () -> Request, routeSlug: String? = null): Pair<Int, String> {
        val raw = executeWithSessionRetry(makeRequest)
        val text = decodeText(raw, routeSlug)
        if (!raw.isSuccessful) {
            throw parseError(raw.code, text)
        }
        return raw.code to text
    }

    private fun parseError(status: Int, text: String): SunsetGatewayException {
        var code = "HTTP_ERROR"
        var message = "요청이 실패했습니다. (HTTP $status)"
        try {
            val error = JSONObject(text).optJSONObject("error")
            if (error != null) {
                code = error.optString("code", code)
                message = error.optString("message", message)
            }
        } catch (_: Exception) {
            // JSON이 아닌 오류 본문은 상태 코드만으로 알립니다.
        }
        return SunsetGatewayException(status, code, message, text)
    }

    /** 게이트웨이에 세션을 발급받고 내부에 보관합니다. 이후 요청에 x-session-token이 붙습니다. */
    fun createSession(): SunsetSession {
        val request = Request.Builder()
            .url("$baseUrl/gw/_session")
            .withClientHeaders()
            .post("{}".toRequestBody(JSON_MEDIA_TYPE))
            .build()
        val raw = executeRaw(request)
        val text = String(raw.bytes, Charsets.UTF_8)
        if (!raw.isSuccessful) throw parseError(raw.code, text)
        val json = JSONObject(text)
        val session = SunsetSession(
            sessionToken = json.getString("sessionToken"),
            expiresAt = json.optString("expiresAt"),
        )
        sessionToken = session.sessionToken
        return session
    }

    /**
     * 범용 요청. 응답 본문 문자열을 반환합니다.
     * bodyJson이 있으면 JSON 본문으로 보내고, encrypt가 true면 v2 프레임으로 암호화합니다.
     * encryptFields를 주면 본문 전체가 아니라 해당 필드만 암호화합니다(encrypt와 동시 사용 불가).
     */
    fun request(
        route: String,
        path: String,
        method: String = "GET",
        bodyJson: String? = null,
        query: Map<String, String> = emptyMap(),
        encrypt: Boolean? = null,
        headers: Map<String, String> = emptyMap(),
        encryptResponse: Boolean? = null,
        compress: SunsetCompress? = null,
        encryptFields: List<String>? = null,
    ): String {
        val upperMethod = method.uppercase()
        val shouldEncrypt = encrypt ?: encryptByDefault
        val fieldEncryption = !encryptFields.isNullOrEmpty()
        require(!(shouldEncrypt && fieldEncryption)) {
            "encrypt(본문 전체)와 encryptFields(필드만)는 함께 쓸 수 없습니다. 하나만 선택하십시오."
        }

        val extraHeaders = LinkedHashMap<String, String>()
        val requestBody: RequestBody? = when {
            bodyJson == null -> {
                require(!fieldEncryption) { "encryptFields는 본문이 있는 요청에서만 쓸 수 있습니다." }
                if (upperMethod == "POST" || upperMethod == "PUT" || upperMethod == "PATCH") {
                    // 빈 본문은 JSON 파서를 쓰는 업스트림이 거부하므로 {}를 보냅니다.
                    "{}".toRequestBody(JSON_MEDIA_TYPE)
                } else {
                    null
                }
            }
            shouldEncrypt -> {
                val result = encryptFrameV2(bodyJson, route.trim('/'), compress ?: this.compress)
                extraHeaders["x-sunset-encrypted"] = "v2"
                if (result.compressed) extraHeaders["x-sunset-content-encoding"] = "gzip"
                result.frame.toRequestBody(ENCRYPTED_MEDIA_TYPE)
            }
            fieldEncryption -> {
                val (body, fieldHeaders) = encryptFields(JSONObject(bodyJson), encryptFields.orEmpty(), route)
                extraHeaders.putAll(fieldHeaders)
                body.toString().toRequestBody(JSON_MEDIA_TYPE)
            }
            else -> bodyJson.toRequestBody(JSON_MEDIA_TYPE)
        }
        if (shouldEncrypt) {
            // 본문이 없는 요청(GET 등)도 응답 암호화를 요청할 수 있습니다.
            if (encryptionKeyBase64 == null) {
                throw IllegalStateException("본문 암호화를 쓰려면 encryptionKeyBase64를 설정해야 합니다.")
            }
            if (encryptResponse ?: this.encryptResponse) {
                extraHeaders["x-sunset-encrypt-response"] = "v2"
            }
        }

        val url = buildUrl(route, path, query)
        return execute(
            makeRequest = {
                val builder = Request.Builder().url(url).withClientHeaders()
                headers.forEach { (key, value) -> builder.header(key, value) }
                extraHeaders.forEach { (key, value) -> builder.header(key, value) }
                builder.method(upperMethod, requestBody).build()
            },
            routeSlug = route.trim('/'),
        ).second
    }

    fun get(
        route: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        encrypt: Boolean? = null,
    ): String = request(route, path, "GET", query = query, encrypt = encrypt)

    fun post(
        route: String,
        path: String,
        bodyJson: String? = null,
        encrypt: Boolean? = null,
        encryptFields: List<String>? = null,
    ): String = request(route, path, "POST", bodyJson = bodyJson, encrypt = encrypt, encryptFields = encryptFields)

    fun put(
        route: String,
        path: String,
        bodyJson: String? = null,
        encrypt: Boolean? = null,
        encryptFields: List<String>? = null,
    ): String = request(route, path, "PUT", bodyJson = bodyJson, encrypt = encrypt, encryptFields = encryptFields)

    fun delete(route: String, path: String, encrypt: Boolean? = null): String =
        request(route, path, "DELETE", encrypt = encrypt)

    /** JSONObject 본문으로 POST하고 JSONObject 응답을 받습니다. */
    fun postJson(
        route: String,
        path: String,
        body: JSONObject,
        encrypt: Boolean? = null,
        encryptFields: List<String>? = null,
    ): JSONObject = JSONObject(post(route, path, body.toString(), encrypt, encryptFields))

    /** JSONObject 응답을 받는 GET. */
    fun getJson(route: String, path: String, query: Map<String, String> = emptyMap()): JSONObject =
        JSONObject(get(route, path, query))

    /**
     * 멀티파트 파일 업로드.
     * fields로 텍스트 필드를 함께 보낼 수 있습니다.
     */
    fun upload(
        route: String,
        path: String,
        file: File,
        fieldName: String = "file",
        contentType: String = "application/octet-stream",
        fields: Map<String, String> = emptyMap(),
    ): String {
        val url = buildUrl(route, path)
        return execute(
            makeRequest = {
                val multipart = MultipartBody.Builder().setType(MultipartBody.FORM)
                fields.forEach { (key, value) -> multipart.addFormDataPart(key, value) }
                multipart.addFormDataPart(fieldName, file.name, file.asRequestBody(contentType.toMediaType()))
                Request.Builder().url(url).withClientHeaders().post(multipart.build()).build()
            },
            routeSlug = route.trim('/'),
        ).second
    }

    /** 바이트 배열 업로드. 파일 이름과 MIME 타입을 직접 지정합니다. */
    fun uploadBytes(
        route: String,
        path: String,
        bytes: ByteArray,
        filename: String,
        fieldName: String = "file",
        contentType: String = "application/octet-stream",
        fields: Map<String, String> = emptyMap(),
    ): String {
        val url = buildUrl(route, path)
        return execute(
            makeRequest = {
                val multipart = MultipartBody.Builder().setType(MultipartBody.FORM)
                fields.forEach { (key, value) -> multipart.addFormDataPart(key, value) }
                multipart.addFormDataPart(fieldName, filename, bytes.toRequestBody(contentType.toMediaType()))
                Request.Builder().url(url).withClientHeaders().post(multipart.build()).build()
            },
            routeSlug = route.trim('/'),
        ).second
    }

    /** 파일 다운로드. 바이트와 파일명(content-disposition)을 반환합니다. */
    fun download(route: String, path: String, query: Map<String, String> = emptyMap()): SunsetDownload {
        val url = buildUrl(route, path, query)
        val raw = executeWithSessionRetry {
            Request.Builder().url(url).withClientHeaders().get().build()
        }
        if (!raw.isSuccessful) {
            throw parseError(raw.code, decodeText(raw, route.trim('/')))
        }
        val disposition = raw.headers.get("Content-Disposition")
        return SunsetDownload(
            bytes = raw.bytes,
            filename = disposition?.let { parseFilename(it) },
            contentType = raw.headers.get("Content-Type"),
            status = raw.code,
        )
    }

    private fun parseFilename(disposition: String): String? {
        val utf8 = Regex("""filename\*=UTF-8''([^;]+)""", RegexOption.IGNORE_CASE).find(disposition)
        if (utf8 != null) {
            return java.net.URLDecoder.decode(utf8.groupValues[1], "UTF-8")
        }
        val plain = Regex("""filename="?([^";]+)"?""", RegexOption.IGNORE_CASE).find(disposition)
        return plain?.groupValues?.get(1)
    }

    private fun aad(routeSlug: String, response: Boolean): ByteArray {
        val prefix = if (response) "sunset-gateway/v2-response" else "sunset-gateway/v2"
        return "$prefix|$routeSlug|$clientAppId".toByteArray(Charsets.UTF_8)
    }

    private fun gzipCompress(bytes: ByteArray): ByteArray {
        val output = ByteArrayOutputStream()
        GZIPOutputStream(output).use { it.write(bytes) }
        return output.toByteArray()
    }

    private fun gzipDecompress(bytes: ByteArray): ByteArray =
        GZIPInputStream(ByteArrayInputStream(bytes)).use { it.readBytes() }

    /**
     * 평문 JSON을 v2 바이너리 프레임 `[0x02][nonce 12B][ciphertext+tag]`로 암호화합니다.
     * 압축 정책에 따라 gzip 후 암호화할 수 있으며, 그 경우 결과의 compressed가 true입니다.
     */
    fun encryptFrameV2(
        plaintext: String,
        routeSlug: String,
        compress: SunsetCompress? = null,
        response: Boolean = false,
    ): SunsetEncryptedFrame {
        var bytes = plaintext.toByteArray(Charsets.UTF_8)
        var compressed = false
        val shouldCompress = when (compress ?: this.compress) {
            SunsetCompress.ALWAYS -> true
            SunsetCompress.NEVER -> false
            SunsetCompress.AUTO -> bytes.size >= COMPRESSION_THRESHOLD_BYTES
        }
        if (shouldCompress) {
            val gzipped = gzipCompress(bytes)
            // 압축해도 커지는 본문은 압축 없이 보내는 편이 가볍습니다.
            if (gzipped.size < bytes.size) {
                bytes = gzipped
                compressed = true
            }
        }
        val nonce = ByteArray(12).also { secureRandom.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keySpec(), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad(routeSlug, response))
        // javax.crypto는 암호문 뒤에 16바이트 인증 태그를 붙여 반환합니다.
        val sealed = cipher.doFinal(bytes)
        val frame = ByteArray(1 + nonce.size + sealed.size)
        frame[0] = 0x02
        nonce.copyInto(frame, destinationOffset = 1)
        sealed.copyInto(frame, destinationOffset = 1 + nonce.size)
        return SunsetEncryptedFrame(frame, compressed)
    }

    /**
     * v2 바이너리 프레임을 복호화해 평문 문자열을 반환합니다.
     * AAD(routeSlug/clientAppId, 요청/응답 구분)가 다르면 GCM 인증이 실패해 거부됩니다.
     */
    fun decryptFrameV2(
        frame: ByteArray,
        routeSlug: String,
        response: Boolean = false,
        compressed: Boolean = false,
    ): String {
        require(frame.size >= 1 + 12 + 16) { "암호화 프레임이 너무 짧습니다." }
        require(frame[0] == 0x02.toByte()) {
            "지원하지 않는 암호화 프레임 버전입니다: 0x${frame[0].toInt().and(0xff).toString(16)}"
        }
        val nonce = frame.copyOfRange(1, 13)
        val sealed = frame.copyOfRange(13, frame.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, keySpec(), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad(routeSlug, response))
        val plain = cipher.doFinal(sealed)
        val bytes = if (compressed) gzipDecompress(plain) else plain
        return String(bytes, Charsets.UTF_8)
    }

    /**
     * 본문 전체가 아니라 민감 필드만 암호화하는 경량 선택지입니다.
     * `listOf("password", "profile.ssn")`처럼 점 경로로 지정하면 해당 값만
     * `{"$enc": "<base64url v2 프레임>"}`으로 바뀌고 나머지는 평문 JSON으로 나갑니다.
     * 값은 JSON으로 직렬화해 암호화하므로 타입이 복원됩니다. 없는 경로는 건너뜁니다.
     * 반환값은 (바뀐 본문 복사본, 요청에 붙일 헤더)입니다. 원본은 바꾸지 않습니다.
     */
    fun encryptFields(
        body: JSONObject,
        fields: List<String>,
        routeSlug: String,
    ): Pair<JSONObject, Map<String, String>> {
        val copy = JSONObject(body.toString())
        val encrypted = mutableListOf<String>()
        for (field in fields) {
            val parts = field.split('.').filter { it.isNotEmpty() }
            if (parts.isEmpty()) continue
            var parent: JSONObject? = copy
            for (part in parts.dropLast(1)) {
                parent = parent?.optJSONObject(part)
                if (parent == null) break
            }
            val target = parent ?: continue
            val leaf = parts.last()
            if (!target.has(leaf)) continue
            val plaintext = when (val value = target.get(leaf)) {
                JSONObject.NULL -> "null"
                is JSONObject, is JSONArray -> value.toString()
                is String -> JSONObject.quote(value)
                is Number, is Boolean -> value.toString()
                else -> JSONObject.quote(value.toString())
            }
            val frame = encryptFrameV2(plaintext, routeSlug.trim('/'), SunsetCompress.NEVER).frame
            val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(frame)
            target.put(leaf, JSONObject().put("\$enc", encoded))
            encrypted.add(field)
        }
        val headers =
            if (encrypted.isEmpty()) emptyMap() else mapOf("x-sunset-encrypted-fields" to encrypted.joinToString(","))
        return copy to headers
    }

    /**
     * 평문 JSON을 v1 계약 형식 `{iv, tag, data}`(base64) 문자열로 암호화합니다.
     * AES-256-GCM, iv 12바이트, tag 16바이트입니다.
     */
    @Deprecated("v1 base64 JSON 봉투는 호환용입니다. 기본 경로인 v2(encrypt 옵션)를 쓰십시오.")
    fun encryptBody(plaintext: String): String {
        val iv = ByteArray(12).also { secureRandom.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, keySpec(), GCMParameterSpec(128, iv))
        // javax.crypto는 암호문 뒤에 16바이트 인증 태그를 붙여 반환합니다.
        val sealed = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val data = sealed.copyOfRange(0, sealed.size - 16)
        val tag = sealed.copyOfRange(sealed.size - 16, sealed.size)

        val encoder = Base64.getEncoder()
        return JSONObject()
            .put("iv", encoder.encodeToString(iv))
            .put("tag", encoder.encodeToString(tag))
            .put("data", encoder.encodeToString(data))
            .toString()
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val ENCRYPTED_MEDIA_TYPE = "application/vnd.sunset.encrypted".toMediaType()
        private const val COMPRESSION_THRESHOLD_BYTES = 1024
    }
}
