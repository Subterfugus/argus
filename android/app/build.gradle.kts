import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
    alias(libs.plugins.serialization)
}

/*
 * Release signing lives OUTSIDE the repo. Resolution order:
 *   1. env JARVIS_STORE_FILE (+ JARVIS_STORE_PASSWORD, JARVIS_KEY_ALIAS, JARVIS_KEY_PASSWORD)
 *   2. env JARVIS_KEYSTORE_PROPERTIES = path to a keystore.properties file
 *   3. ~/.jarvis-keys/keystore.properties
 * keystore.properties keys: storeFile, storePassword, keyAlias, keyPassword.
 * With none present, debug builds (and the never-shipped "verify" variant) still assemble, but a release build
 * stops: a debug-signed release would ship in the installer and on GitHub, and phones refuse to update over
 * the installed app with it.
 */
val releaseKeys: Properties? = run {
    val env = System.getenv()
    val storeFromEnv = env["JARVIS_STORE_FILE"]
    if (storeFromEnv != null) {
        Properties().apply {
            setProperty("storeFile", storeFromEnv)
            setProperty("storePassword", env["JARVIS_STORE_PASSWORD"] ?: "")
            setProperty("keyAlias", env["JARVIS_KEY_ALIAS"] ?: "jarvis")
            setProperty("keyPassword", env["JARVIS_KEY_PASSWORD"] ?: env["JARVIS_STORE_PASSWORD"] ?: "")
        }
    } else {
        val file = env["JARVIS_KEYSTORE_PROPERTIES"]?.let(::File)
            ?: File(System.getProperty("user.home"), ".jarvis-keys/keystore.properties")
        if (!file.isFile) {
            null
        } else {
            Properties().apply {
                file.inputStream().use { load(it) }
                val sf = File(getProperty("storeFile"))
                if (!sf.isAbsolute) setProperty("storeFile", File(file.parentFile, sf.path).absolutePath)
            }
        }
    }
}

android {
    namespace = "dev.jarvis.app"
    compileSdk = 37
    buildToolsVersion = "36.1.0"

    // The fonts' licences (OFL) ship inside the APK, from android/third_party/fonts.
    sourceSets["main"].assets.srcDir("../third_party/fonts")

    defaultConfig {
        applicationId = "dev.jarvis.app"
        minSdk = 31
        targetSdk = 36
        versionCode = 46
        versionName = "1.22.0"
        // Galaxy phones are arm64; x86_64 keeps emulators working. Drops ~9 MB of 32-bit ML Kit natives.
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
        buildConfigField("boolean", "SHOW_WHEN_LOCKED", "false")
    }

    signingConfigs {
        if (releaseKeys != null) {
            create("release") {
                storeFile = file(releaseKeys.getProperty("storeFile"))
                storePassword = releaseKeys.getProperty("storePassword")
                keyAlias = releaseKeys.getProperty("keyAlias")
                keyPassword = releaseKeys.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            // No applicationIdSuffix: res/xml/shortcuts.xml targets the fixed package dev.jarvis.app.
            versionNameSuffix = "-debug"
        }
        release {
            // Never the debug key (see releaseKeys above; packageRelease fails without the release keys).
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        // Identical to release (R8, keep rules, signing) but may draw over the lock screen, so the
        // UI can be exercised over adb on a PIN-locked test device. Never ship this variant.
        create("verify") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            matchingFallbacks += "release"
            buildConfigField("boolean", "SHOW_WHEN_LOCKED", "true")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}")
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin { jvmToolchain(21) }

// A release build without the release keys fails here, when it would package or sign (not at configuration,
// so assembleDebug and the unit tests still run without them).
if (releaseKeys == null) {
    tasks.configureEach {
        if (Regex("^(package|sign)Release(Bundle)?$").matches(name)) {
            doFirst {
                throw GradleException(
                    "No release signing keys: set JARVIS_STORE_FILE (and its passwords), JARVIS_KEYSTORE_PROPERTIES, " +
                        "or create ~/.jarvis-keys/keystore.properties. A release is never signed with the debug key.",
                )
            }
        }
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.foundation)
    implementation(libs.compose.animation)
    implementation(libs.compose.material3)
    implementation(libs.compose.tooling.preview)
    debugImplementation(libs.compose.tooling)
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.process)
    implementation(libs.navigation.compose)
    implementation(libs.serialization.json)
    implementation(libs.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.camerax.core)
    implementation(libs.camerax.camera2)
    implementation(libs.camerax.lifecycle)
    implementation(libs.camerax.view)
    implementation(libs.mlkit.barcode)
    testImplementation(libs.junit)
}
