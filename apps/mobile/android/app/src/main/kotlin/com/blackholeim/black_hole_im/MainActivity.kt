package com.blackholeim.black_hole_im

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.os.Build
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMethodCodec
import java.io.ByteArrayOutputStream
import java.io.File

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
            when {
                path == null -> result.notImplemented()
                call.method == "firstFrame" -> result.success(runCatching { firstFrame(path) }.getOrNull())
                call.method == "imageThumbnail" -> result.success(runCatching { imageThumbnail(path) }.getOrNull())
                else -> result.notImplemented()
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
            return jpegThumbnail(frame)
        } finally {
            retriever.release()
        }
    }

    private fun imageThumbnail(path: String): ByteArray? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val source = ImageDecoder.createSource(File(path))
            val frame = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                val scale = minOf(1f, 160f / maxOf(info.size.width, info.size.height))
                decoder.setTargetSize(
                    (info.size.width * scale).toInt().coerceAtLeast(1),
                    (info.size.height * scale).toInt().coerceAtLeast(1)
                )
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            }
            return jpegThumbnail(frame)
        }
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, options)
        if (options.outWidth <= 0 || options.outHeight <= 0) return null
        options.inJustDecodeBounds = false
        options.inSampleSize = 1
        while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > 320) {
            options.inSampleSize *= 2
        }
        return BitmapFactory.decodeFile(path, options)?.let(::jpegThumbnail)
    }

    private fun jpegThumbnail(frame: Bitmap): ByteArray? {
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
            return null
        } finally {
            frame.recycle()
        }
    }
}
