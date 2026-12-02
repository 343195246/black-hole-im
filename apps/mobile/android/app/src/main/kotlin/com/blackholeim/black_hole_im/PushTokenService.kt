package com.blackholeim.black_hole_im

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import com.google.firebase.messaging.FirebaseMessagingService

// Older clients used FCM's fallback channel. Keep its identity so upgrades
// continue to honour a user's chosen sound, importance or silenced channel.
const val MESSAGE_CHANNEL_ID = "fcm_fallback_notification_channel"

fun registerMessageChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(MESSAGE_CHANNEL_ID) != null) return
    val channel = NotificationChannel(MESSAGE_CHANNEL_ID, "消息", NotificationManager.IMPORTANCE_DEFAULT)
    val name = context.resources.getResourceEntryName(R.raw.message)
    val sound = Uri.parse("android.resource://${context.packageName}/raw/$name")
    channel.setSound(sound, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).build())
    manager.createNotificationChannel(channel)
}

class PushTokenService : FirebaseMessagingService() {
    companion object {
        @Volatile var changed: (() -> Unit)? = null
    }

    override fun onCreate() {
        super.onCreate()
        registerMessageChannel(this)
    }

    override fun onNewToken(token: String) {
        // Each opted-in instance obtains the active token through the channel.
        changed?.invoke()
    }
}
