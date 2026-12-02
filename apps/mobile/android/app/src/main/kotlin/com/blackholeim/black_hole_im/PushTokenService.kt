package com.blackholeim.black_hole_im

import com.google.firebase.messaging.FirebaseMessagingService

class PushTokenService : FirebaseMessagingService() {
    companion object {
        @Volatile var changed: (() -> Unit)? = null
    }

    override fun onNewToken(token: String) {
        // Each opted-in instance obtains the active token through the channel.
        changed?.invoke()
    }
}
