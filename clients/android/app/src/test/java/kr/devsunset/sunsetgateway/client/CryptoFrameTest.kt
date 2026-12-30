package kr.devsunset.sunsetgateway.client

import dev.sunset.gateway.SunsetCompress
import dev.sunset.gateway.SunsetGatewayClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 앱이 재사용하는 Kotlin SDK 암호화의 로컬 단위 테스트.
 * 게이트웨이 없이 v2 프레임 왕복과 필드 암호화 형태만 검증합니다.
 */
class CryptoFrameTest {

    private fun client() = SunsetGatewayClient(
        baseUrl = "http://localhost:8280",
        apiKey = "test-key",
        app = "demo-web",
        encryptionKeyBase64 = DemoDefaults.ENCRYPTION_KEY_BASE64,
        appId = "demo-web",
    )

    @Test
    fun `v2 프레임은 고정 29바이트 오버헤드로 왕복한다`() {
        val sdk = client()
        val plaintext = """{"hello":"sunset"}"""
        val frame = sdk.encryptFrameV2(plaintext, "sample", SunsetCompress.NEVER)
        assertEquals(plaintext.toByteArray(Charsets.UTF_8).size + 29, frame.frame.size)
        assertEquals(0x02.toByte(), frame.frame[0])
        assertEquals(plaintext, sdk.decryptFrameV2(frame.frame, "sample"))
    }

    @Test
    fun `필드 암호화는 지정 필드만 enc로 바꾼다`() {
        val sdk = client()
        val body = JSONObject().put("user", "demo").put("secret", "비밀값")
        val (encrypted, headers) = sdk.encryptFields(body, listOf("secret"), "sample")
        assertEquals("demo", encrypted.getString("user"))
        assertTrue(encrypted.getJSONObject("secret").has("\$enc"))
        assertEquals("secret", headers["x-sunset-encrypted-fields"])
        // 원본은 바뀌지 않습니다.
        assertEquals("비밀값", body.getString("secret"))
    }
}
