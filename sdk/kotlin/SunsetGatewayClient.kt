package dev.sunset.gateway

import java.io.File
import java.io.IOException
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/**
 * SUNSET GATEWAY Android/Kotlin 클라이언트.
 *
 * 단일 파일로 복사해 쓰는 SDK입니다. OkHttp와 org.json(Android 기본 포함)만 사용합니다.
 * 모든 호출은 게이트웨이의 `/gw/:slug/*` 경로로 나갑니다.
 * route는 관리자 콘솔에 등록한 라우트 슬러그, path는 업스트림 경로입니다.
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

class SunsetGatewayClient(
    baseUrl: String,
    private val apiKey: String,
    private val app: String? = null,
    private val appVersion: String? = null,
    private val os: String? = "Android",
    private val osVersion: String? = null,
    private val device: String? = null,
    /** 본문 암호화 키(base64 32바이트). encrypt 사용 시 필요합니다. */
    private val encryptionKeyBase64: String? = null,
    /** 모든 요청 본문을 기본으로 암호화할지 여부. */
    private val encryptByDefault: Boolean = false,
    private val httpClient: OkHttpClient = OkHttpClient(),
) {
    private val baseUrl: String = baseUrl.trimEnd('/')

    /** 현재 보관 중인 세션 토큰. createSession()이 채웁니다. */
    @Volatile
    var sessionToken: String? = null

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

    private fun execute(request: Request): Pair<Int, String> {
        httpClient.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                throw parseError(response.code, text)
            }
            return response.code to text
        }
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
        val (_, text) = execute(request)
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
     * bodyJson이 있으면 JSON 본문으로 보내고, encrypt가 true면 AES-256-GCM으로 암호화합니다.
     */
    fun request(
        route: String,
        path: String,
        method: String = "GET",
        bodyJson: String? = null,
        query: Map<String, String> = emptyMap(),
        encrypt: Boolean? = null,
        headers: Map<String, String> = emptyMap(),
    ): String {
        val builder = Request.Builder()
            .url(buildUrl(route, path, query))
            .withClientHeaders()
        headers.forEach { (key, value) -> builder.header(key, value) }

        val upperMethod = method.uppercase()
        val requestBody: RequestBody? = when {
            bodyJson == null -> if (upperMethod == "POST" || upperMethod == "PUT") {
                "".toRequestBody(JSON_MEDIA_TYPE)
            } else {
                null
            }
            encrypt ?: encryptByDefault -> {
                builder.header("x-sunset-encrypted", "aes-256-gcm")
                encryptBody(bodyJson).toRequestBody(JSON_MEDIA_TYPE)
            }
            else -> bodyJson.toRequestBody(JSON_MEDIA_TYPE)
        }
        builder.method(upperMethod, requestBody)
        return execute(builder.build()).second
    }

    fun get(route: String, path: String, query: Map<String, String> = emptyMap()): String =
        request(route, path, "GET", query = query)

    fun post(route: String, path: String, bodyJson: String? = null, encrypt: Boolean? = null): String =
        request(route, path, "POST", bodyJson = bodyJson, encrypt = encrypt)

    fun put(route: String, path: String, bodyJson: String? = null, encrypt: Boolean? = null): String =
        request(route, path, "PUT", bodyJson = bodyJson, encrypt = encrypt)

    fun delete(route: String, path: String): String =
        request(route, path, "DELETE")

    /** JSONObject 본문으로 POST하고 JSONObject 응답을 받습니다. */
    fun postJson(route: String, path: String, body: JSONObject, encrypt: Boolean? = null): JSONObject =
        JSONObject(post(route, path, body.toString(), encrypt))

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
        val multipart = MultipartBody.Builder().setType(MultipartBody.FORM)
        fields.forEach { (key, value) -> multipart.addFormDataPart(key, value) }
        multipart.addFormDataPart(fieldName, file.name, file.asRequestBody(contentType.toMediaType()))
        val request = Request.Builder()
            .url(buildUrl(route, path))
            .withClientHeaders()
            .post(multipart.build())
            .build()
        return execute(request).second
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
        val multipart = MultipartBody.Builder().setType(MultipartBody.FORM)
        fields.forEach { (key, value) -> multipart.addFormDataPart(key, value) }
        multipart.addFormDataPart(fieldName, filename, bytes.toRequestBody(contentType.toMediaType()))
        val request = Request.Builder()
            .url(buildUrl(route, path))
            .withClientHeaders()
            .post(multipart.build())
            .build()
        return execute(request).second
    }

    /** 파일 다운로드. 바이트와 파일명(content-disposition)을 반환합니다. */
    fun download(route: String, path: String, query: Map<String, String> = emptyMap()): SunsetDownload {
        val request = Request.Builder()
            .url(buildUrl(route, path, query))
            .withClientHeaders()
            .get()
            .build()
        httpClient.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                throw parseError(response.code, response.body?.string().orEmpty())
            }
            val disposition = response.header("Content-Disposition")
            val filename = disposition?.let { parseFilename(it) }
            return SunsetDownload(
                bytes = response.body?.bytes() ?: ByteArray(0),
                filename = filename,
                contentType = response.header("Content-Type"),
                status = response.code,
            )
        }
    }

    private fun parseFilename(disposition: String): String? {
        val utf8 = Regex("""filename\*=UTF-8''([^;]+)""", RegexOption.IGNORE_CASE).find(disposition)
        if (utf8 != null) {
            return java.net.URLDecoder.decode(utf8.groupValues[1], "UTF-8")
        }
        val plain = Regex("""filename="?([^";]+)"?""", RegexOption.IGNORE_CASE).find(disposition)
        return plain?.groupValues?.get(1)
    }

    /**
     * 평문 JSON을 계약 형식 `{iv, tag, data}`(base64) 문자열로 암호화합니다.
     * AES-256-GCM, iv 12바이트, tag 16바이트입니다.
     */
    fun encryptBody(plaintext: String): String {
        val keyBase64 = encryptionKeyBase64
            ?: throw IllegalStateException("본문 암호화를 쓰려면 encryptionKeyBase64를 설정해야 합니다.")
        val keyBytes = Base64.getDecoder().decode(keyBase64)
        require(keyBytes.size == 32) { "암호화 키는 32바이트여야 합니다. 현재 ${keyBytes.size}바이트입니다." }

        val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.ENCRYPT_MODE,
            SecretKeySpec(keyBytes, "AES"),
            GCMParameterSpec(128, iv),
        )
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
    }
}
