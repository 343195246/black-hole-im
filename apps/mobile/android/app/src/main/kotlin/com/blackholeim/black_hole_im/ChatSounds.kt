package com.blackholeim.black_hole_im

import android.app.NotificationManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Build
import android.util.Log
import androidx.lifecycle.Lifecycle
import io.flutter.embedding.android.FlutterActivity
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

private const val TAG = "BlackHoleAlerts"

internal class ChatSounds(private val activity: FlutterActivity, messenger: BinaryMessenger) {
    private val channel = MethodChannel(messenger, "blackhole/alerts")
    private var player: MediaPlayer? = null
    private var owner: Int? = null

    private fun suppression(message: Boolean): String? {
        val resumed = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        val audio = activity.getSystemService(AudioManager::class.java)
        val notifications = activity.getSystemService(NotificationManager::class.java)
        val settings = if (message && Build.VERSION.SDK_INT >= 26)
            notifications.getNotificationChannel(MESSAGE_CHANNEL_ID) else null
        return foregroundSoundSuppression(resumed, audio.ringerMode,
            notifications.currentInterruptionFilter, settings?.importance, settings != null && settings.sound == null)
    }

    init {
        channel.setMethodCallHandler { call, result ->
            val requestedOwner = call.argument<Int>("owner")
            when {
                requestedOwner == null -> result.notImplemented()
                call.method == "stop" -> {
                    if (owner == requestedOwner) stop()
                    result.success(null)
                }
                call.method == "play" -> {
                    play(requestedOwner, call.argument<String>("tone"))
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun play(requestedOwner: Int, tone: String?) {
        val resource = when (tone) {
            "voice-call" -> R.raw.voice_call
            "video-call" -> R.raw.video_call
            "message" -> R.raw.message
            else -> return
        }
        stop()
        val message = tone == "message"
        val reason = suppression(message)
        if (reason != null) {
            Log.d(TAG, "$tone skipped: $reason")
            return
        }
        val effect = MediaPlayer()
        player = effect
        owner = requestedOwner
        try {
            effect.setAudioAttributes(AudioAttributes.Builder()
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .setUsage(if (message) AudioAttributes.USAGE_NOTIFICATION else AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .build())
            activity.resources.openRawResourceFd(resource).use { fd ->
                effect.setDataSource(fd.fileDescriptor, fd.startOffset, fd.length)
            }
            effect.setOnPreparedListener { prepared ->
                if (player !== prepared) return@setOnPreparedListener
                try {
                    // onPause releases the player. Recheck in case a system
                    // sound preference changed during asynchronous preparation.
                    val blocked = suppression(message)
                    if (blocked == null) {
                        prepared.start()
                        val stream = if (message) AudioManager.STREAM_NOTIFICATION else AudioManager.STREAM_RING
                        val audio = activity.getSystemService(AudioManager::class.java)
                        Log.d(TAG, "$tone started: volume ${audio.getStreamVolume(stream)}/${audio.getStreamMaxVolume(stream)}")
                    } else {
                        Log.d(TAG, "$tone skipped: $blocked")
                        stop()
                    }
                } catch (error: RuntimeException) {
                    Log.w(TAG, "$tone could not start", error)
                    stop()
                }
            }
            effect.setOnCompletionListener { if (player === it) stop() }
            effect.setOnErrorListener { failed, code, extra ->
                if (player === failed) {
                    Log.w(TAG, "$tone player error $code/$extra")
                    stop()
                }
                true
            }
            effect.prepareAsync()
        } catch (error: Exception) {
            Log.w(TAG, "$tone could not prepare", error)
            stop()
        }
    }

    fun stop() {
        val old = player
        player = null
        owner = null
        old?.setOnPreparedListener(null)
        old?.setOnCompletionListener(null)
        old?.setOnErrorListener(null)
        old?.release()
    }

    fun close() {
        channel.setMethodCallHandler(null)
        stop()
    }
}

// Posting background notifications needs separate permission. Foreground
// playback follows the Activity lifecycle, ringer mode and actual channel.
internal fun foregroundSoundSuppression(
    resumed: Boolean,
    ringerMode: Int,
    filter: Int,
    importance: Int?,
    channelSilent: Boolean
): String? = when {
    !resumed -> "activity paused"
    ringerMode != AudioManager.RINGER_MODE_NORMAL -> "silent or vibrate"
    filter == NotificationManager.INTERRUPTION_FILTER_NONE ||
        filter == NotificationManager.INTERRUPTION_FILTER_ALARMS ||
        filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY -> "do not disturb"
    channelSilent || importance != null && importance in
        NotificationManager.IMPORTANCE_NONE..NotificationManager.IMPORTANCE_LOW -> "silent channel"
    else -> null
}
