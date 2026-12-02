package com.blackholeim.black_hole_im

import android.app.NotificationManager
import android.media.AudioManager
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class ChatSoundsTest {
    @Test fun resumedActivityPlaysWithoutAPushChannelOrReadableDndState() {
        // The OS reports UNKNOWN when it cannot disclose its global filter.
        assertNull(foregroundSoundSuppression(true, AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_UNKNOWN, null, false))
        assertNull(foregroundSoundSuppression(true, AudioManager.RINGER_MODE_NORMAL,
            NotificationManager.INTERRUPTION_FILTER_ALL, NotificationManager.IMPORTANCE_DEFAULT, false))
    }

    @Test fun knownQuietModesAndBackgroundStaySilent() {
        val normal = AudioManager.RINGER_MODE_NORMAL
        val all = NotificationManager.INTERRUPTION_FILTER_ALL
        assertNotNull(foregroundSoundSuppression(false, normal, all, null, false))
        for (mode in listOf(AudioManager.RINGER_MODE_SILENT, AudioManager.RINGER_MODE_VIBRATE)) {
            assertNotNull(foregroundSoundSuppression(true, mode, all, null, false))
        }
        for (filter in listOf(NotificationManager.INTERRUPTION_FILTER_NONE,
            NotificationManager.INTERRUPTION_FILTER_ALARMS, NotificationManager.INTERRUPTION_FILTER_PRIORITY)) {
            assertNotNull(foregroundSoundSuppression(true, normal, filter, null, false))
        }
        for (importance in NotificationManager.IMPORTANCE_NONE..NotificationManager.IMPORTANCE_LOW) {
            assertNotNull(foregroundSoundSuppression(true, normal, all, importance, false))
        }
        assertNotNull(foregroundSoundSuppression(true, normal, all, NotificationManager.IMPORTANCE_DEFAULT, true))
    }
}
