package dev.jarvis.app.voice

import android.media.AudioDeviceInfo
import android.media.AudioManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HeadsetMicTest {
    private val earpiece = AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
    private val speaker = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
    private val sco = AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    private val le = AudioDeviceInfo.TYPE_BLE_HEADSET

    @Test
    fun picksTheBluetoothHeadset() {
        assertEquals(2, HeadsetMicRules.choose(listOf(earpiece, speaker, sco), AudioManager.MODE_NORMAL, wanted = true))
        assertEquals(1, HeadsetMicRules.choose(listOf(speaker, le), AudioManager.MODE_NORMAL, wanted = true))
    }

    @Test
    fun leavesItAloneWhenOffInACallOrWithoutOne() {
        assertNull(HeadsetMicRules.choose(listOf(sco), AudioManager.MODE_NORMAL, wanted = false))
        assertNull(HeadsetMicRules.choose(listOf(sco), AudioManager.MODE_IN_CALL, wanted = true))
        assertNull(HeadsetMicRules.choose(listOf(sco), AudioManager.MODE_IN_COMMUNICATION, wanted = true))
        assertNull(HeadsetMicRules.choose(listOf(earpiece, speaker), AudioManager.MODE_NORMAL, wanted = true))
    }
}
