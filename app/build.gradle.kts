plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "org.snorelab.recorder"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.snorelab.recorder"
        minSdk = 30
        targetSdk = 35
        // CI run number keeps versionCode increasing so sideloaded updates install over the old one.
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = "0.1.0"
    }

    signingConfigs {
        // MVP: a shared key committed to the repo so every build can update the previous one.
        // Replace with a private key (CI secret) before sharing the APK with anyone else.
        create("shared") {
            storeFile = file("snorelab-shared.keystore")
            storePassword = "android"
            keyAlias = "snorelab"
            keyPassword = "android"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("shared")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
}
