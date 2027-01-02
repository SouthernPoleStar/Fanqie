plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.chaquo.python")
}

android {
    namespace = "com.fanqiereader.android"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.fanqiereader.android"
        minSdk = 26
        targetSdk = 34
        versionCode = 4
        versionName = "1.4.9-android-glass"
        resourceConfigurations += listOf("zh-rCN", "en")
        ndk {
            // 只打包 64 位运行时：覆盖现代真机与 x86_64 模拟器，控制 APK 体积
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.2")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.documentfile:documentfile:1.0.1")
}

chaquopy {
    defaultConfig {
        version = "3.11"
        buildPython("python3.11")
        pyc {
            src = false
        }
    }
}
