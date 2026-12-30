package kr.devsunset.sunsetgateway.client

import java.io.IOException
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.RequestBody
import okhttp3.Response
import okio.Buffer
import okio.BufferedSink
import okio.ForwardingSink
import okio.buffer

/** 화면 로그에 남는 HTTP 교환 1건. 상태 코드·소요 시간·추적 ID·본문을 모두 담습니다. */
data class Exchange(
    val id: Long,
    val label: String,
    val method: String,
    val url: String,
    val status: Int?,
    val durationMs: Long,
    val traceId: String?,
    val requestBytes: Long,
    val responseBytes: Long,
    val requestHeaders: String,
    val requestBodyPreview: String,
    val responseHeaders: String,
    val responseBodyPreview: String,
    val error: String? = null,
    /** SDK가 복호화한 응답 평문 미리보기(암호화 응답일 때만 채워집니다). */
    val decodedPreview: String? = null,
) {
    val ok: Boolean get() = status != null && status in 200..299
}

/**
 * SDK에 주입하는 OkHttp 인터셉터. 모든 교환을 기록하고, 업로드 본문을 감싸
 * 진행률을 보고합니다. 비밀 헤더(API 키·세션·Authorization)는 마스킹합니다.
 */
class CaptureInterceptor(
    private val labelProvider: () -> String,
    private val onExchange: (Exchange) -> Unit,
    private val onUploadProgress: (sentBytes: Long, totalBytes: Long) -> Unit,
) : Interceptor {

    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val startedAt = System.nanoTime()
        var sentBytes = 0L
        val body = original.body
        val countingBody = body?.let { delegate ->
            object : RequestBody() {
                override fun contentType(): MediaType? = delegate.contentType()
                override fun contentLength(): Long = delegate.contentLength()
                override fun isOneShot(): Boolean = delegate.isOneShot()
                override fun writeTo(sink: BufferedSink) {
                    val counting = object : ForwardingSink(sink) {
                        override fun write(source: Buffer, byteCount: Long) {
                            super.write(source, byteCount)
                            sentBytes += byteCount
                            onUploadProgress(sentBytes, delegate.contentLength())
                        }
                    }.buffer()
                    delegate.writeTo(counting)
                    counting.flush()
                }
            }
        }
        val request = if (countingBody != null) {
            original.newBuilder().method(original.method, countingBody).build()
        } else {
            original
        }
        val requestPreview = previewRequestBody(original)
        try {
            val response = chain.proceed(request)
            val durationMs = (System.nanoTime() - startedAt) / 1_000_000
            val peeked = try {
                response.peekBody(MAX_PREVIEW_BYTES).bytes()
            } catch (_: Exception) {
                ByteArray(0)
            }
            onExchange(
                Exchange(
                    id = nextId(),
                    label = labelProvider(),
                    method = original.method,
                    url = original.url.toString(),
                    status = response.code,
                    durationMs = durationMs,
                    traceId = response.header("x-request-id")
                        ?: response.header("x-sunset-request-id"),
                    requestBytes = if (sentBytes > 0) sentBytes else maxOf(0, body?.contentLength() ?: 0),
                    responseBytes = response.body?.contentLength()?.takeIf { it >= 0 }
                        ?: peeked.size.toLong(),
                    requestHeaders = formatHeaders(original.headers.toMultimap()),
                    requestBodyPreview = requestPreview,
                    responseHeaders = formatHeaders(response.headers.toMultimap()),
                    responseBodyPreview = previewBytes(peeked, response.header("x-sunset-encrypted")),
                ),
            )
            return response
        } catch (error: IOException) {
            val durationMs = (System.nanoTime() - startedAt) / 1_000_000
            onExchange(
                Exchange(
                    id = nextId(),
                    label = labelProvider(),
                    method = original.method,
                    url = original.url.toString(),
                    status = null,
                    durationMs = durationMs,
                    traceId = null,
                    requestBytes = sentBytes,
                    responseBytes = 0,
                    requestHeaders = formatHeaders(original.headers.toMultimap()),
                    requestBodyPreview = requestPreview,
                    responseHeaders = "",
                    responseBodyPreview = "",
                    error = "${error.javaClass.simpleName}: ${error.message}",
                ),
            )
            throw error
        }
    }

    private fun previewRequestBody(request: okhttp3.Request): String {
        val body = request.body ?: return "(본문 없음)"
        val contentType = body.contentType()?.toString().orEmpty()
        if (contentType.startsWith("multipart/")) {
            return "(multipart 본문 ${body.contentLength()}바이트 — 파일 내용은 표시하지 않습니다)"
        }
        if (request.header("x-sunset-encrypted") == "v2") {
            return "(v2 암호화 프레임 ${body.contentLength()}바이트 — 고정 오버헤드 29바이트 포함)"
        }
        return try {
            val buffer = Buffer()
            body.writeTo(buffer)
            val text = buffer.readUtf8()
            if (text.length > MAX_PREVIEW_CHARS) text.take(MAX_PREVIEW_CHARS) + "\n…(이하 생략)" else text
        } catch (_: Exception) {
            "(본문 미리보기 실패)"
        }
    }

    private fun previewBytes(bytes: ByteArray, encryptedHeader: String?): String {
        if (bytes.isEmpty()) return "(본문 없음)"
        if (encryptedHeader == "v2") {
            val hex = bytes.take(32).joinToString(" ") { "%02x".format(it) }
            return "(v2 암호화 프레임 ${bytes.size}바이트)\n$hex …"
        }
        val text = String(bytes, Charsets.UTF_8)
        return if (text.length > MAX_PREVIEW_CHARS) text.take(MAX_PREVIEW_CHARS) + "\n…(이하 생략)" else text
    }

    private fun formatHeaders(headers: Map<String, List<String>>): String =
        headers.entries.joinToString("\n") { (name, values) ->
            val shown = if (name.lowercase() in SECRET_HEADERS) {
                values.joinToString(", ") { maskSecret(it) }
            } else {
                values.joinToString(", ")
            }
            "$name: $shown"
        }

    companion object {
        private const val MAX_PREVIEW_BYTES = 64L * 1024
        private const val MAX_PREVIEW_CHARS = 4000
        private val SECRET_HEADERS = setOf("x-api-key", "x-session-token", "authorization")

        @Volatile
        private var counter = 0L

        @Synchronized
        private fun nextId(): Long = ++counter

        fun maskSecret(value: String): String =
            if (value.length <= 8) "••••" else value.take(4) + "••••" + value.takeLast(2)
    }
}
