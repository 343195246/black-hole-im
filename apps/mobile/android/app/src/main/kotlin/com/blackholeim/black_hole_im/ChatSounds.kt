package com.blackholeim.black_hole_im

import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Build
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

internal class ChatSounds(private val activity: Activity, messenger: BinaryMessenger) {
    private val channel = MethodChannel(messenger, "blackhole/alerts")
    private var player: MediaPlayer? = null
    private var owner: Int? = null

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
        if (!activity.hasWindowFocus()) return
        val audio = activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        if (audio.ringerMode != AudioManager.RINGER_MODE_NORMAL) return
        val notifications = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 23 &&
            notifications.currentInterruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL) return
        val message = tone == "message"
        if (message && Build.VERSION.SDK_INT >= 24 && !notifications.areNotificationsEnabled()) return
        if (message && Build.VERSION.SDK_INT >= 26) {
            val settings = notifications.getNotificationChannel(MESSAGE_CHANNEL_ID)
            if (settings != null &&
                (settings.importance < NotificationManager.IMPORTANCE_DEFAULT || settings.sound == null)) return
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
                if (player === prepared) {
                    if (activity.hasWindowFocus()) prepared.start() else stop()
                }
            }
            effect.setOnCompletionListener { if (player === it) stop() }
            effect.setOnErrorListener { failed, _, _ ->
                if (player === failed) stop()
                true
            }
            effect.prepareAsync()
        } catch (_: Exception) {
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
