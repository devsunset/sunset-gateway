// 루트 빌드 파일: 플러그인 버전만 선언하고 실제 설정은 :app 모듈이 맡습니다.
plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.compose) apply false
}
