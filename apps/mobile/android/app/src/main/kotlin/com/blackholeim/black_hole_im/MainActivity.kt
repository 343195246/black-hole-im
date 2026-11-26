package com.blackholeim.black_hole_im

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.os.Build
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMethodCodec
import java.io.ByteArrayOutputStream

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger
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
