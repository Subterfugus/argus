package dev.jarvis.app.tools

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.telecom.TelecomManager
import android.telephony.TelephonyManager
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.coroutines.resume

/**
 * The phone's half of "Calls for me": a call the PC talks on. The PC core decides everything
 * (who, what to say, when to stop); the phone only looks up the number, checks it's ready,
 * places the call, reports whether it's still going, and hangs up.
 *
 * Call audio never passes through this app: Android doesn't let a normal app hear or speak
 * into a call. The phone sends it to the PC over Bluetooth (Phone Link calling), which is why
 * [check] reports the Bluetooth hands-free devices the call would use.
 *
 * These tools are advertised to the PC with the `phone_callbridge_` prefix, which the PC hides
 * from the model: only its call engine uses them, after the user approved the call.
 */
class CallBridge(private val ctx: Context, private val contacts: ContactBook) {

    private fun has(p: String) = ctx.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    /** {name, number, kind, fromContacts} — or a plain sentence when there's no match. */
    fun lookup(who: String): ToolOutcome {
        val q = who.trim()
        if (q.isEmpty()) return ToolOutcome(false, "Who should I call?")
        val m = when (val r = contacts.lookup(q)) {
            is ContactLookup.Found -> r.match
            // Never pick between two people for a call: the PC asks the user.
            is ContactLookup.Ambiguous -> return ToolOutcome(false, "More than one contact fits. ${r.question}")
            ContactLookup.NotFound -> return ToolOutcome(
                false,
                if (!contacts.hasPermission() && !contacts.looksLikeNumber(q)) "Argus needs contacts access on the phone to find $q."
                else "I couldn't find $q in the phone's contacts.",
            )
        }
        val fromContacts = m.kind != "number"
        val json = buildJsonObject {
            put("name", m.name)
            put("number", m.number)
            put("kind", if (fromContacts) m.kind else "")
            put("fromContacts", fromContacts)
        }
        return ToolOutcome(true, json.toString())
    }

    /** {ready, missing[], inCall, callAudioDevices[], problem?} */
    suspend fun check(): ToolOutcome {
        val missing = missingPermissions()
        val inCall = has(Manifest.permission.READ_PHONE_STATE) && lineState() != TelephonyManager.CALL_STATE_IDLE
        val devices = if (has(Manifest.permission.BLUETOOTH_CONNECT)) headsetDevices() else emptyList()
        val problem = when {
            missing.isNotEmpty() -> null
            !hasTelephony() -> "This phone can't place phone calls."
            !bluetoothOn() -> "Bluetooth is off on the phone, so the call's audio can't reach the PC. Turn Bluetooth on and make sure Phone Link calling is connected."
            else -> null
        }
        val json = buildJsonObject {
            put("ready", missing.isEmpty() && !inCall && problem == null)
            put("missing", JsonArray(missing.map { JsonPrimitive(it) }))
            put("inCall", inCall)
            put("callAudioDevices", JsonArray(devices.map { JsonPrimitive(it) }))
            if (problem != null) put("problem", problem)
        }
        return ToolOutcome(true, json.toString())
    }

    /** Places the call straight away (no dialer screen). Refuses emergency, short and special numbers. */
    @SuppressLint("MissingPermission")
    fun dial(raw: String): ToolOutcome {
        val number = raw.trim()
        CallRules.blockReason(number)?.let { return ToolOutcome(false, it) }
        if (isEmergency(number)) return ToolOutcome(false, "Argus never calls emergency numbers.")
        if (!has(Manifest.permission.CALL_PHONE)) return ToolOutcome(false, "Argus needs the Phone calls permission on the phone to place calls.")
        if (has(Manifest.permission.READ_PHONE_STATE) && lineState() != TelephonyManager.CALL_STATE_IDLE) {
            return ToolOutcome(false, "The phone is already on a call.")
        }
        val telecom = ctx.getSystemService(TelecomManager::class.java) ?: return ToolOutcome(false, "This phone can't place phone calls.")
        return try {
            // placeCall needs no activity start, so it works while Argus is in the background.
            telecom.placeCall(Uri.fromParts("tel", number, null), null)
            ToolOutcome(true, "Dialing.")
        } catch (e: SecurityException) {
            Log.w(TAG, "placeCall refused", e)
            ToolOutcome(false, "The phone didn't let Argus place the call.")
        } catch (e: Exception) {
            Log.w(TAG, "placeCall failed", e)
            ToolOutcome(false, "The phone couldn't place the call.")
        }
    }

    /** Ends the current call. */
    @SuppressLint("MissingPermission")
    fun hangup(): ToolOutcome {
        if (!has(Manifest.permission.ANSWER_PHONE_CALLS)) return ToolOutcome(false, "Argus needs the Call status & hang up permission on the phone to end calls.")
        val telecom = ctx.getSystemService(TelecomManager::class.java) ?: return ToolOutcome(false, "This phone has no calls to end.")
        return try {
            @Suppress("DEPRECATION")
            val ended = telecom.endCall()
            if (ended || (has(Manifest.permission.READ_PHONE_STATE) && lineState() == TelephonyManager.CALL_STATE_IDLE)) ToolOutcome(true, "Hung up.")
            else ToolOutcome(false, "The phone didn't end the call. Hang up on the phone.")
        } catch (e: Exception) {
            Log.w(TAG, "endCall failed", e)
            ToolOutcome(false, "The phone didn't end the call. Hang up on the phone.")
        }
    }

    /** {state: idle|ringing|offhook} */
    fun status(): ToolOutcome {
        if (!has(Manifest.permission.READ_PHONE_STATE)) return ToolOutcome(false, "Argus needs the Call status & hang up permission on the phone.")
        val state = when (lineState()) {
            TelephonyManager.CALL_STATE_RINGING -> "ringing"
            TelephonyManager.CALL_STATE_OFFHOOK -> "offhook"
            else -> "idle"
        }
        return ToolOutcome(true, buildJsonObject { put("state", state) }.toString())
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    /** Names match the rows in Settings → Permissions. */
    fun missingPermissions(): List<String> = buildList {
        if (!has(Manifest.permission.CALL_PHONE)) add("Phone calls")
        if (!has(Manifest.permission.READ_PHONE_STATE) || !has(Manifest.permission.ANSWER_PHONE_CALLS)) add("Call status & hang up")
        if (!has(Manifest.permission.BLUETOOTH_CONNECT)) add("Nearby devices")
    }

    @SuppressLint("MissingPermission")
    private fun callState(): Int = try {
        ctx.getSystemService(TelephonyManager::class.java)?.callStateForSubscription ?: TelephonyManager.CALL_STATE_IDLE
    } catch (e: SecurityException) {
        TelephonyManager.CALL_STATE_IDLE
    }

    /**
     * The cell call state, or OFFHOOK for a call some calling app holds (Google Voice over Wi-Fi, for
     * example): those don't show in the cell call state, but Telecom knows about them.
     */
    @SuppressLint("MissingPermission")
    private fun lineState(): Int {
        val cell = callState()
        if (cell != TelephonyManager.CALL_STATE_IDLE) return cell
        val telecomBusy = try {
            ctx.getSystemService(TelecomManager::class.java)?.isInCall == true
        } catch (e: SecurityException) {
            false
        }
        return if (telecomBusy) TelephonyManager.CALL_STATE_OFFHOOK else TelephonyManager.CALL_STATE_IDLE
    }

    private fun hasTelephony() = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_CALLING)

    private fun bluetoothOn() = ctx.getSystemService(BluetoothManager::class.java)?.adapter?.isEnabled == true

    private fun isEmergency(number: String): Boolean = try {
        ctx.getSystemService(TelephonyManager::class.java)?.isEmergencyNumber(number) == true
    } catch (e: Exception) {
        // Unknown → the static list in CallRules already ran; don't block ordinary numbers on an API hiccup.
        false
    }

    /**
     * Names of the Bluetooth devices connected to the phone for calls (hands-free profile), e.g. the
     * PC through Phone Link. Uses the alias the user gave the device too, when it has one.
     */
    @SuppressLint("MissingPermission")
    private suspend fun headsetDevices(): List<String> {
        val adapter = ctx.getSystemService(BluetoothManager::class.java)?.adapter ?: return emptyList()
        if (!adapter.isEnabled) return emptyList()
        val viaProfile = withContext(Dispatchers.Main) {
            withTimeoutOrNull(3_000) {
                suspendCancellableCoroutine<List<String>> { cont ->
                    val listener = object : BluetoothProfile.ServiceListener {
                        override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                            val names = try {
                                proxy.connectedDevices.flatMap { d -> listOfNotNull(d.name, d.alias).distinct() }
                            } catch (e: SecurityException) {
                                emptyList()
                            }
                            try { adapter.closeProfileProxy(BluetoothProfile.HEADSET, proxy) } catch (_: Exception) {}
                            if (cont.isActive) cont.resume(names)
                        }

                        override fun onServiceDisconnected(profile: Int) {}
                    }
                    val ok = try { adapter.getProfileProxy(ctx, listener, BluetoothProfile.HEADSET) } catch (e: SecurityException) { false }
                    if (!ok && cont.isActive) cont.resume(emptyList())
                }
            }
        }
        if (!viaProfile.isNullOrEmpty()) return viaProfile
        // Fallback: the call-audio outputs Android lists while a hands-free device is connected.
        val audio = ctx.getSystemService(AudioManager::class.java) ?: return emptyList()
        return audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            .filter { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
            .mapNotNull { it.productName?.toString()?.takeIf { n -> n.isNotBlank() } }
            .distinct()
    }

    companion object {
        private const val TAG = "CallBridge"
    }
}

/** Pure rules for numbers the phone refuses to dial for a call Argus talks on (unit-tested). */
object CallRules {
    /** Emergency and crisis numbers around the world (the PC checks these too). */
    private val EMERGENCY = setOf(
        "911", "112", "999", "000", "988", "110", "119", "100", "101", "102", "108", "120", "122", "190", "192", "193", "194",
        "197", "15", "17", "18", "08", "066", "060", "061", "1122", "111", "113", "123", "933",
    )

    fun blockReason(raw: String): String? {
        val s = raw.trim()
        if (s.isEmpty()) return "No number to call."
        if (s.any { it == '*' || it == '#' }) return "Argus doesn't dial * or # codes."
        if (s.any { it == ',' || it == ';' || it.lowercaseChar() == 'p' || it.lowercaseChar() == 'w' || it.lowercaseChar() == 'x' }) {
            return "Argus doesn't dial numbers with pauses or extensions."
        }
        if (s.any { !(it.isDigit() || it in " +-().") }) return "That isn't a phone number Argus can dial."
        val digits = s.filter { it.isDigit() }
        if (digits in EMERGENCY || digits.trimStart('0') in EMERGENCY) return "Argus never calls emergency numbers."
        if (digits.length < 7) return "Argus doesn't dial short or special numbers."
        return null
    }
}
