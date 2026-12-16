package dev.jarvis.app.places

import android.content.Context
import android.util.Log
import dev.jarvis.app.graph
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.ParkingSpot
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.tools.PhoneLocation
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * "Where did I park?": the spot is saved on the phone first (works offline, no AI) and synced with the PC, which
 * answers the question in chat. Newest [ParkingSpot.at] wins; a clear is a newer record with cleared = true, so an
 * older save from a phone that was offline can't bring a picked-up car back. Pure rules, unit-tested.
 */
object ParkingPlan {
    const val HISTORY = 10

    fun current(s: ParkingState): ParkingSpot? = s.spot?.takeIf { !it.cleared }

    private fun pushed(s: ParkingState): List<ParkingSpot> =
        (listOfNotNull(current(s)) + s.history).distinctBy { it.at }.take(HISTORY)

    fun save(s: ParkingState, spot: ParkingSpot): ParkingState = s.copy(spot = spot, history = pushed(s), unsynced = true)

    /** Same spot, new note (its time stays: it's still when the car was left). */
    fun note(s: ParkingState, note: String?): ParkingState {
        val cur = current(s) ?: return s
        return s.copy(spot = cur.copy(note = note?.trim()?.take(120)?.ifBlank { null }), unsynced = true)
    }

    fun clear(s: ParkingState, now: Long): ParkingState {
        val cur = current(s) ?: return s
        return s.copy(spot = cur.copy(cleared = true, at = maxOf(now, cur.at + 1)), history = pushed(s), unsynced = true)
    }

    /** What the PC holds (null = none, or picked up). The phone's own unsent change goes first. */
    fun fromCore(s: ParkingState, core: ParkingSpot?): ParkingState {
        if (s.unsynced) return s
        val mine = s.spot
        if (core == null) {
            // Picked up (said to Argus on the PC).
            return if (mine != null && !mine.cleared) s.copy(spot = mine.copy(cleared = true), history = pushed(s)) else s
        }
        if (mine == null || core.at > mine.at || (core.at == mine.at && core != mine)) {
            return s.copy(spot = core, history = if (mine != null && core.at != mine.at) pushed(s) else s.history)
        }
        return s
    }

    /** The PC has [sent] (or newer). */
    fun synced(s: ParkingState, sent: ParkingSpot): ParkingState = if (s.spot == sent) s.copy(unsynced = false) else s

    /** Degrees from north, 0..360, from one point to another. */
    fun bearing(fromLat: Double, fromLon: Double, toLat: Double, toLon: Double): Double {
        val p1 = Math.toRadians(fromLat)
        val p2 = Math.toRadians(toLat)
        val dl = Math.toRadians(toLon - fromLon)
        val y = sin(dl) * cos(p2)
        val x = cos(p1) * sin(p2) - sin(p1) * cos(p2) * cos(dl)
        return (Math.toDegrees(atan2(y, x)) + 360) % 360
    }

    fun compass(deg: Double): String = listOf("north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west")[((deg / 45).roundToInt()) % 8]

    /** "just now", "25 min ago", "3 h 10 min ago", "2 days ago". */
    fun ago(ms: Long): String {
        val m = (ms / 60_000).toInt()
        return when {
            m < 2 -> "just now"
            m < 60 -> "$m min ago"
            m < 24 * 60 -> if (m % 60 == 0 || m >= 6 * 60) "${m / 60} h ago" else "${m / 60} h ${m % 60} min ago"
            else -> "${m / (24 * 60)} day${if (m >= 48 * 60) "s" else ""} ago"
        }
    }

    /** "You parked 25 min ago at 12 High Street (level 3)." for the offline assistant. */
    fun say(spot: ParkingSpot?, now: Long): String {
        if (spot == null || spot.cleared) return "I don't have a parking spot saved. Say “I parked here” next time."
        val where = spot.address?.takeIf { it.isNotBlank() }?.let { " at $it" }
            ?: " at %.5f, %.5f".format(java.util.Locale.ROOT, spot.lat, spot.lon)
        val note = spot.note?.takeIf { it.isNotBlank() }?.let { " ($it)" } ?: ""
        return "You parked ${ago(now - spot.at)}$where$note."
    }

    fun distanceText(m: Double): String = if (m < 1000) "${maxOf(10, (m / 10).roundToInt() * 10)} m" else if (m < 10_000) "%.1f km".format(m / 1000) else "${(m / 1000).roundToInt()} km"
}

@Serializable
data class ParkingState(
    /** The latest record, a cleared one too (it keeps an older save from coming back). */
    val spot: ParkingSpot? = null,
    /** Earlier spots, newest first. */
    val history: List<ParkingSpot> = emptyList(),
    /** Changed here and not yet sent to the PC. */
    val unsynced: Boolean = false,
)

/** Android side: SharedPreferences, the fix, and parking.set / parking.get with the PC. */
object Parking {
    private const val TAG = "Parking"
    private const val PREFS = "parking"
    private const val KEY = "state"
    private val lock = Any()
    private val _state = MutableStateFlow<ParkingState?>(null)
    private val syncMutex = Mutex()
    /** The tile or launcher shortcut asked for the parking sheet: "open", or "save" (save the spot too). */
    val request = MutableStateFlow<String?>(null)

    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun state(ctx: Context): StateFlow<ParkingState?> {
        load(ctx)
        return _state.asStateFlow()
    }

    fun load(ctx: Context): ParkingState = synchronized(lock) {
        _state.value ?: (sp(ctx).getString(KEY, null)?.let { runCatching { WireJson.decodeFromString(ParkingState.serializer(), it) }.getOrNull() } ?: ParkingState())
            .also { _state.value = it }
    }

    fun update(ctx: Context, f: (ParkingState) -> ParkingState): ParkingState = synchronized(lock) {
        val prev = load(ctx)
        val next = f(prev)
        if (next != prev) {
            sp(ctx).edit().putString(KEY, WireJson.encodeToString(ParkingState.serializer(), next)).apply()
            _state.value = next
        }
        next
    }

    /**
     * Save the phone's position as the parking spot: waits a few seconds for a good fix (GPS + fused), then a last
     * fix up to 2 min old. Throws with a readable message when there's none.
     */
    suspend fun saveHere(ctx: Context, note: String? = null): ParkingSpot {
        if (PhoneLocation.access(ctx) == dev.jarvis.app.tools.LocationAccess.OFF) error("Argus can't use location on this phone. Allow it in Settings → Permissions.")
        val loc = PhoneLocation.fixFor(ctx, highAccuracy = true, maxAgeMs = 2 * 60_000L)
            ?: error("Couldn't get a location fix. Try again by a window or outside.")
        val spot = ParkingSpot(
            lat = loc.latitude,
            lon = loc.longitude,
            accuracyM = if (loc.hasAccuracy()) loc.accuracy.toDouble().let { (it * 10).roundToInt() / 10.0 } else null,
            at = System.currentTimeMillis(),
            note = note?.trim()?.take(120)?.ifBlank { null },
            address = PhoneLocation.addressOf(ctx, loc)?.take(160),
        )
        update(ctx) { ParkingPlan.save(it, spot) }
        return spot
    }

    /** The PC sent its spot (parking.get / parking.updated). */
    fun onCore(ctx: Context, spot: ParkingSpot?) {
        update(ctx) { ParkingPlan.fromCore(it, spot) }
    }

    /** Send an unsent change, else take the PC's. Safe on every connect. */
    suspend fun sync(ctx: Context) = syncMutex.withLock {
        val g = ctx.graph
        if (!g.client.state.value.isConnected) return@withLock
        val s = load(ctx)
        try {
            val sent = s.spot
            val res = if (s.unsynced && sent != null) {
                g.client.rpc(Methods.PARKING_SET, buildJsonObject { put("spot", WireJson.encodeToJsonElement(ParkingSpot.serializer(), sent)) }, 10_000)
            } else {
                g.client.rpc(Methods.PARKING_GET, timeoutMs = 10_000)
            }
            val core = if (res == null || res is JsonNull) null else runCatching { WireJson.decodeFromJsonElement(ParkingSpot.serializer(), res) }.getOrNull()
            update(ctx) { st -> ParkingPlan.fromCore(if (sent != null) ParkingPlan.synced(st, sent) else st, core) }
        } catch (e: RpcException) {
            // An older PC without parking: the phone keeps it to itself.
            Log.i(TAG, "parking sync refused: ${e.message}")
            s.spot?.let { sent -> update(ctx) { ParkingPlan.synced(it, sent) } }
        } catch (e: Exception) {
            Log.i(TAG, "parking not synced: ${e.message}")
        }
    }

    /** phone_core_place park: saved here, and the PC stores what this returns. */
    suspend fun saveForCore(ctx: Context, note: String?): Pair<Boolean, String> = try {
        val spot = saveHere(ctx, note)
        update(ctx) { ParkingPlan.synced(it, spot) }
        true to WireJson.encodeToString(ParkingSpot.serializer(), spot)
    } catch (e: IllegalStateException) {
        false to (e.message ?: "Couldn't save the spot.")
    }
}
