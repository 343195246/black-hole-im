package com.blackholeim.black_hole_im

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.os.Build
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMethodCodec
import java.io.ByteArrayOutputStream

class MainActivity : FlutterActivity() {
    private var permissionResult: MethodChannel.Result? = null

    private fun loadPushToken(result: MethodChannel.Result) {
        if (!getSystemService(NotificationManager::class.java).areNotificationsEnabled()) {
            result.success(mapOf("state" to "denied"))
            return
        }
        if (FirebaseApp.getApps(this).isEmpty()) {
            result.success(mapOf("state" to "unconfigured"))
            return
        }
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            if (task.isSuccessful) result.success(mapOf("state" to "ready", "token" to task.result))
            else result.success(mapOf("state" to "unavailable"))
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code == 5108) {
            val result = permissionResult
            permissionResult = null
            if (result != null) loadPushToken(result)
        }
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        PushTokenService.changed = null
        permissionResult?.success(mapOf("state" to "unavailable"))
        permissionResult = null
        super.cleanUpFlutterEngine(flutterEngine)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger
        val push = MethodChannel(messenger, "blackhole/push")
        PushTokenService.changed = { runOnUiThread { push.invokeMethod("tokenChanged", null) } }
        push.setMethodCallHandler { call, result ->
            if (call.method != "token") result.notImplemented()
            else if (FirebaseApp.getApps(this).isEmpty()) result.success(mapOf("state" to "unconfigured"))
            else if (call.arguments == true && Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                if (permissionResult != null) result.success(mapOf("state" to "unavailable"))
                else {
                    permissionResult = result
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 5108)
                }
            } else loadPushToken(result)
        }
        MethodChannel(messenger, "blackhole/local-state").setMethodCallHandler { call, result ->
            if (call.method == "directory") result.success(noBackupFilesDir.absolutePath)
            else result.notImplemented()
        }
        val channel = MethodChannel(
            messenger,
            "blackhole/video-poster",
            StandardMethodCodec.INSTANCE,
            messenger.makeBackgroundTaskQueue()
        )
        channel.setMethodCallHandler { call, result ->
            val path = call.arguments as? String
            if (call.method != "firstFrame" || path == null) {
                result.notImplemented()
            } else {
                result.success(runCatching { firstFrame(path) }.getOrNull())
            }
        }
    }

    private fun firstFrame(path: String): ByteArray? {
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(path)
            val option = MediaMetadataRetriever.OPTION_CLOSEST_SYNC
            val frame = (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                retriever.getScaledFrameAtTime(0, option, 160, 160)
            } else {
                retriever.getFrameAtTime(0, option)
            }) ?: return null
            try {
                for (size in listOf(160, 112, 80, 56)) {
                    val scale = minOf(1f, size.toFloat() / maxOf(frame.width, frame.height))
                    val scaled = Bitmap.createScaledBitmap(
                        frame,
                        (frame.width * scale).toInt().coerceAtLeast(1),
                        (frame.height * scale).toInt().coerceAtLeast(1),
                        true
                    )
                    try {
                        val jpeg = ByteArrayOutputStream()
                        if (scaled.compress(Bitmap.CompressFormat.JPEG, 63, jpeg) && jpeg.size() <= 1800) {
                            return jpeg.toByteArray()
                        }
                    } finally {
                        if (scaled !== frame) scaled.recycle()
                    }
                }
            } finally {
                frame.recycle()
            }
            return null
        } finally {
            retriever.release()
        }
    }
}
