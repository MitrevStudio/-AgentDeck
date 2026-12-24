plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// -PvoiceEmulator       builds for the x86_64 emulator instead of a phone (arm64-v8a).
val emulator = providers.gradleProperty("voiceEmulator").isPresent

// The version of the GitHub release, as in mobile/android: AGENTDECK_VERSION=1.23.4 -> "1.23.4", 1023004. A build at
// home is 0.0.0.
val appVersion = providers.environmentVariable("AGENTDECK_VERSION").orNull ?: "0.0.0"
val appCode = appVersion.substringBefore('-').split('.').map { it.toInt() }.let { (major, minor, patch) -> maxOf(1, major * 1_000_000 + minor * 1_000 + patch) }
// The release key, from the secrets of the release workflow; never in the repository.
val releaseKey = providers.environmentVariable("ANDROID_KEYSTORE_FILE").orNull

android {
    namespace = "com.mitrevstudio.agentdeck.voice"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.mitrevstudio.agentdeck.voice"
        minSdk = 28
        targetSdk = 36
        versionCode = appCode
        versionName = appVersion
        ndk { abiFilters += if (emulator) "x86_64" else "arm64-v8a" }
    }

    signingConfigs {
        if (releaseKey != null) create("release") {
            storeFile = file(releaseKey)
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("ANDROID_KEY_ALIAS")
            keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // A build at home is signed with the debug key: the workflow refuses to publish one.
            signingConfig = signingConfigs.getByName(if (releaseKey != null) "release" else "debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    packaging {
        jniLibs { pickFirsts += "**/libc++_shared.so" }
        resources { excludes += setOf("org/bouncycastle/pqc/**", "org/bouncycastle/x509/**", "META-INF/versions/9/OSGI-INF/MANIFEST.MF", "META-INF/LICENSE*", "META-INF/NOTICE*") }
    }
    // The language is changed inside the app: an app bundle must carry both.
    bundle { language { enableSplit = false } }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    lint {
        warningsAsErrors = false
        abortOnError = true
        // Versions are chosen together with :link, not bumped by a lint hint.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation(project(":link"))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.webrtc.android)
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(libs.zxing.core)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
