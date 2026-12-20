import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.madsbuch.commonplace.onyxpen"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}

dependencies {
    implementation(project(":tauri-android"))
    // Onyx's pen SDK (DRAW-9), from the local repository scripts/android-onyx.mjs
    // lays out (its files checked against pinned digests). Two of what it
    // names were only ever on JCenter, and the pen layer never reaches them.
    implementation("com.onyx.android.sdk:onyxsdk-pen:1.5.9") {
        exclude(group = "com.tencent", module = "mmkv")
        exclude(group = "pub.devrel", module = "easypermissions")
    }
}
