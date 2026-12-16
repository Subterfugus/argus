package dev.jarvis.app.data

import android.content.Context
import android.content.SharedPreferences
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class ReplyVoice { CORE, DEVICE }

data class UserPrefs(
    /** Keep a foreground service so the PC can reach the phone while backgrounded. */
    val persistentConnection: Boolean = true,
    /** Speak replies to spoken requests. */
    val speakReplies: Boolean = true,
    /** Core (the Google voice, same as desktop) or Android TextToSpeech. */
    val replyVoice: ReplyVoice = ReplyVoice.CORE,
    /** Provider/model override for new conversations; null = desktop default. */
    val provider: String? = null,
    val model: String? = null,
    /** Haptics on key actions. */
    val haptics: Boolean = true,
    /** Listen through a connected Bluetooth headset's mic (best effort; see HeadsetMic). */
    val headsetMic: Boolean = true,
    /** Last Settings.appearance.scene seen from the PC, so a cold start opens in the right theme. */
    val scene: String = "void",
    /** Last Settings.appearance.orb seen from the PC: the sphere colour, which is also the app's accent. */
    val orb: String = "ice",
    /** The Quick Settings tile is in the quick panel (from AskJarvisTileService callbacks). */
    val tileAdded: Boolean = false,
    /** Update version the user said "Not now" to; a newer one shows again. */
    val dismissedUpdate: String? = null,
    /** Last Settings.persona.name seen from the PC, for the offline assistant ("Friday, set a timer"). */
    val assistantName: String? = null,
    /** The Assist sheet opens over the lock screen (side key, tile): harmless asks go straight through, the rest
     *  ask for the phone to be unlocked first (assist/LockedAsk.kt). */
    val lockScreenAsk: Boolean = true,
)

/** Plain (non-secret) preferences, observable. */
class AppPrefs(context: Context) {
    private val sp: SharedPreferences = context.getSharedPreferences("prefs", Context.MODE_PRIVATE)
    private val _prefs = MutableStateFlow(read())
    val prefs: StateFlow<UserPrefs> = _prefs.asStateFlow()

    /**
     * This phone's id on the PC. Kept in its own file (device.xml), which backups and device transfers leave out
     * (data_extraction_rules.xml): a phone restored from this one must not claim to be it. Before 1.12 it lived in
     * prefs.xml, which is backed up; it moves over once, so the paired phone keeps its id.
     */
    val deviceId: String = DeviceIdStore.resolve(
        current = context.getSharedPreferences(DEVICE_FILE, Context.MODE_PRIVATE),
        legacy = sp,
    )

    fun update(block: (UserPrefs) -> UserPrefs) {
        val next = block(_prefs.value)
        sp.edit()
            .putBoolean("persistent", next.persistentConnection)
            .putBoolean("speak", next.speakReplies)
            .putString("replyVoice", next.replyVoice.name)
            .putString("provider", next.provider)
            .putString("model", next.model)
            .putBoolean("haptics", next.haptics)
            .putBoolean("headsetMic", next.headsetMic)
            .putString("scene", next.scene)
            .putString("orb", next.orb)
            .putBoolean("tileAdded", next.tileAdded)
            .putString("dismissedUpdate", next.dismissedUpdate)
            .putString("assistantName", next.assistantName)
            .putBoolean("lockScreenAsk", next.lockScreenAsk)
            .apply()
        _prefs.value = next
    }

    private fun read() = UserPrefs(
        persistentConnection = sp.getBoolean("persistent", true),
        speakReplies = sp.getBoolean("speak", true),
        replyVoice = runCatching { ReplyVoice.valueOf(sp.getString("replyVoice", null) ?: "CORE") }
            .getOrDefault(ReplyVoice.CORE),
        provider = sp.getString("provider", null),
        model = sp.getString("model", null),
        haptics = sp.getBoolean("haptics", true),
        headsetMic = sp.getBoolean("headsetMic", true),
        scene = sp.getString("scene", null) ?: "void",
        orb = sp.getString("orb", null) ?: "ice",
        tileAdded = sp.getBoolean("tileAdded", false),
        dismissedUpdate = sp.getString("dismissedUpdate", null),
        assistantName = sp.getString("assistantName", null),
        lockScreenAsk = sp.getBoolean("lockScreenAsk", true),
    )
}

/** The file that holds [AppPrefs.deviceId]; never backed up. */
const val DEVICE_FILE = "device"

/** Where the device id lives, and its one-time move out of the backed-up prefs. */
internal object DeviceIdStore {
    const val KEY = "deviceId"

    /** Keeps a stored id; else moves the old backed-up one over (and removes it there); else makes a new one. */
    fun resolve(current: SharedPreferences, legacy: SharedPreferences, newId: () -> String = { UUID.randomUUID().toString() }): String {
        current.getString(KEY, null)?.let { id ->
            if (legacy.contains(KEY)) legacy.edit().remove(KEY).apply()
            return id
        }
        val id = legacy.getString(KEY, null) ?: newId()
        // Written synchronously before the old copy goes, so a crash in between can't lose the id.
        current.edit().putString(KEY, id).commit()
        if (legacy.contains(KEY)) legacy.edit().remove(KEY).apply()
        return id
    }
}
