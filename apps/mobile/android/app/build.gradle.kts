import java.security.KeyStore
import java.security.cert.X509Certificate
import java.util.Properties
import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    // Apply the Flutter Gradle plugin after the Android application plugin.
    id("dev.flutter.flutter-gradle-plugin")
}

val signingFile = providers.environmentVariable("IM_ANDROID_SIGNING_PROPERTIES").orNull?.let { file(it) }
val releaseKeys = Properties().apply {
    if (signingFile?.isFile == true) signingFile.inputStream().use { load(it) }
}
val keystore = releaseKeys.getProperty("storeFile")?.let { signingFile!!.parentFile.resolve(it) }
val signingReady = keystore?.isFile == true && listOf("storePassword", "keyAlias", "keyPassword").all {
    !releaseKeys.getProperty(it).isNullOrBlank()
}
val firebaseConfig = providers.environmentVariable("IM_ANDROID_GOOGLE_SERVICES").orNull?.let { file(it) }
val packageId = "com.blackholeim.black_hole_im"

abstract class PrepareNotificationSounds : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sounds: DirectoryProperty
    @get:OutputDirectory
    abstract val resOutput: DirectoryProperty

    @TaskAction
    fun generate() {
        val raw = resOutput.get().dir("raw").asFile
        raw.mkdirs()
        for (name in listOf("message.wav", "voice-call.wav", "video-call.wav")) {
            sounds.file(name).get().asFile.copyTo(raw.resolve(name.replace('-', '_')), overwrite = true)
        }
    }
}

android {
    namespace = "com.blackholeim.black_hole_im"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = packageId
        if (firebaseConfig != null) {
            val config = JsonSlurper().parse(firebaseConfig) as Map<*, *>
            val project = config["project_info"] as Map<*, *>
            val clients = config["client"] as List<*>
            val client = clients.filterIsInstance<Map<*, *>>().single { entry ->
                val info = entry["client_info"] as Map<*, *>
                (info["android_client_info"] as Map<*, *>)["package_name"] == packageId
            }
            val info = client["client_info"] as Map<*, *>
            val apiKey = (client["api_key"] as List<*>).filterIsInstance<Map<*, *>>().first()["current_key"]
            for ((name, value) in mapOf("google_app_id" to info["mobilesdk_app_id"],
                "google_api_key" to apiKey, "gcm_defaultSenderId" to project["project_number"],
                "project_id" to project["project_id"])) {
                require(value is String && value.isNotBlank()) { "Invalid Firebase Android client configuration" }
                resValue("string", name, value)
            }
        }
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    buildFeatures { resValues = true }
    signingConfigs {
        if (signingReady) create("release") {
            storeFile = keystore
            storePassword = releaseKeys.getProperty("storePassword")
            keyAlias = releaseKeys.getProperty("keyAlias")
            keyPassword = releaseKeys.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release")
        }
    }
}

androidComponents.onVariants { variant ->
    val prepare = tasks.register<PrepareNotificationSounds>("prepare${variant.name.replaceFirstChar { it.uppercaseChar() }}NotificationSounds") {
        sounds.set(layout.projectDirectory.dir("../../assets/sounds"))
    }
    variant.sources.res?.addGeneratedSourceDirectory(prepare, PrepareNotificationSounds::resOutput)
}

gradle.taskGraph.whenReady {
    val releaseOutputs = setOf("assembleRelease", "bundleRelease", "packageRelease", "packageReleaseBundle", "signReleaseBundle")
    if (allTasks.any { it.project == project && it.name in releaseOutputs }) {
        require(signingReady) { "Release signing requires IM_ANDROID_SIGNING_PROPERTIES, an external keystore, storePassword, keyAlias and keyPassword." }
        val store = KeyStore.getInstance(keystore!!, releaseKeys.getProperty("storePassword").toCharArray())
        val certificate = store.getCertificate(releaseKeys.getProperty("keyAlias")) as? X509Certificate
        require(certificate != null && !certificate.subjectX500Principal.name.contains("CN=Android Debug", ignoreCase = true)) {
            "Release signing requires a non-debug certificate for the configured alias."
        }
    }
}

dependencies {
    implementation("com.google.firebase:firebase-messaging:26.0.2")
    testImplementation("junit:junit:4.13.2")
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
