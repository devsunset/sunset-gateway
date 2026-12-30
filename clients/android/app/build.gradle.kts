plugins {
    alias(libs.plugins.android.application)
    // AGP 9.x는 Kotlin을 내장하므로 kotlin-android 플러그인은 적용하지 않고,
    // Compose 컴파일러 플러그인만 Kotlin 버전과 맞춰 적용합니다.
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "kr.devsunset.sunsetgateway.client"
    // Compose BOM 2026.12 라이브러리가 compileSdk 37.1 이상을 요구합니다.
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "kr.devsunset.sunsetgateway.client"
        // Kotlin SDK가 java.util.Base64를 쓰므로 API 26 이상이 필요합니다.
        minSdk = 26
        targetSdk = 37
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
    }

    sourceSets {
        getByName("main") {
            // 암호화 v2·세션·파일 전송은 저장소의 Kotlin SDK 단일 파일을 그대로
            // 재사용합니다(복사본을 두면 프로토콜이 갈라집니다).
            kotlin.directories.add("build/generated/sdk")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

// SDK 소스를 빌드 시점에 가져옵니다. CLI 예제(ClientTestExample.kt)는 제외하고,
// SDK KDoc 안의 "/gw/:slug/*" 표기가 Kotlin 중첩 주석으로 해석돼 컴파일이 깨지는
// 문제를 피하려 그 표기만 바꿉니다. SDK 원본이 고쳐지면 이 치환은 무해합니다.
val prepareSdkSource = tasks.register<Copy>("prepareSdkSource") {
    from("../../../sdk/kotlin") {
        include("SunsetGatewayClient.kt")
        filter { line: String -> line.replace("/gw/:slug/*", "/gw/:slug/...") }
    }
    into(layout.buildDirectory.dir("generated/sdk"))
}

tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    dependsOn(prepareSdkSource)
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.coroutines.android)

    debugImplementation(libs.androidx.compose.ui.tooling.preview)

    testImplementation(libs.junit)
    testImplementation(libs.org.json)
    testImplementation(libs.okhttp)
}
