package kr.devsunset.sunsetgateway.client

/**
 * 로컬 데모 전용 기본값. apps/gateway/src/config.ts의 DEMO_* 값과 동일합니다.
 * 운영 환경에서는 반드시 콘솔에서 발급한 키로 교체하고 데모 클라이언트(demo-web)를
 * 삭제하십시오. 이 값들은 공개 저장소의 데모 시드와 짝을 이루는 값이라
 * 실제 비밀값이 아닙니다.
 */
object DemoDefaults {
    const val GATEWAY_URL = "http://10.0.2.2:8280"
    const val ROUTE_SLUG = "sample"
    const val APP_ID = "demo-web"
    const val API_KEY = "sg_demo_local_only_change_me"
    const val ENCRYPTION_KEY_BASE64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
    const val USERNAME = "demo"
    const val PASSWORD = "demo1234"
}
