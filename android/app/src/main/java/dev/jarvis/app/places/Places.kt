package dev.jarvis.app.places

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.util.Log
import dev.jarvis.app.graph
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.NotifyEvent
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.reminders.BackupPlan
import dev.jarvis.app.reminders.Backups
import dev.jarvis.app.service.Notifications
import dev.jarvis.app.tools.PhoneLocation
import java.time.ZonedDateTime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Android side of [PlacePlan]: keeps the fences in SharedPreferences, gets fixes, shows the reminder and tells
 * core (timers.placeFired), now or when the PC is next reachable.
 *
 * Where fixes come from. This app has no Play Services dependency (so no GeofencingClient), and none is added
 * for this. What's used instead, cheapest first:
 *  - The passive provider, by PendingIntent: every fix any app on the phone gets (Maps, Google's own location
 *    services, a weather widget) is handed to us too. No power of our own, and it keeps working with the app
 *    process gone.
 *  - LocationManager.addProximityAlert per fence: the platform's own geofence, run by the system, so it also
 *    survives the app being killed. In the background Android evaluates it only every ~30 min from fixes it
 *    already has, which is why it's a wake-up here and never trusted by itself (it counts a fix vaguer than the
 *    radius as inside).
 *  - Our own single fixes when they matter (PlacePlan.nextCheck): a balanced-power one (wifi/cell, no GPS) on an
 *    inexact alarm that comes round sooner the closer the phone is to a circle it could cross, and a
 *    high-accuracy one only to confirm a crossing.
 * A running GPS listener or fixed-interval fused updates would be more prompt but spend the same power all day,
 * far from any place; this spends it near the places. Registrations die with a reboot or a force stop, so
 * [reschedule] puts them back (BootReceiver, app start).
 *
 * Needs "Allow all the time" location: without it Android delivers none of the above while the app is closed.
 * [access] tells core (phone_core_place status), which then refuses to make a reminder that could never go off.
 */
object Places {
    private const val TAG = "Places"
    private const val PREFS = "places"
    private const val KEY_STATE = "state"
    const val ACTION_CHECK = "dev.jarvis.app.action.PLACE_CHECK"
    const val ACTION_PROXIMITY = "dev.jarvis.app.action.PLACE_PROXIMITY"
    const val ACTION_PASSIVE = "dev.jarvis.app.action.PLACE_PASSIVE"

    private val lock = Any()
    private var cached: PlaceState? = null
    /** Fence id → the circle registered for it ("lat,lon,r"), in this process. */
    private val registered = HashMap<String, String>()
    private var passiveOn = false
    private val _state = MutableStateFlow(PlaceState())
    /** For the UI: the fences watched here. */
    val state: StateFlow<PlaceState> = _state.asStateFlow()
    private val checkMutex = Mutex()
    private val syncMutex = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(ctx: Context): PlaceState = synchronized(lock) {
        cached ?: (
            sp(ctx).getString(KEY_STATE, null)
                ?.let { runCatching { WireJson.decodeFromString(PlaceState.serializer(), it) }.getOrNull() }
                ?: PlaceState()
            ).also {
            cached = it
            _state.value = it
        }
    }

    /** Apply [f], persist, and bring the registrations and the check alarm in line. */
    fun update(ctx: Context, f: (PlaceState) -> PlaceState): PlaceState = synchronized(lock) {
        val prev = load(ctx)
        val next = f(prev)
        if (next != prev) {
            sp(ctx).edit().putString(KEY_STATE, WireJson.encodeToString(PlaceState.serializer(), next)).commit()
            cached = next
            _state.value = next
        }
        apply(ctx, next)
        next
    }

    fun init(ctx: Context) = reschedule(ctx)

    /** After boot, an app update or a cold start: the system forgot the proximity alerts and passive request. */
    fun reschedule(ctx: Context) {
        synchronized(lock) {
            registered.clear()
            passiveOn = false
        }
        update(ctx) { PlacePlan.prune(it, System.currentTimeMillis()) }
    }

    data class Access(val enabled: Boolean, val precise: Boolean, val background: Boolean)

    fun access(ctx: Context): Access {
        val fine = ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val bg = ctx.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
        val on = ctx.getSystemService(LocationManager::class.java)?.isLocationEnabled == true
        return Access(enabled = on && (fine || coarse), precise = fine, background = bg && (fine || coarse))
    }

    // ── from core ──

    /** timers.list / timers.updated: the place reminders this phone watches. */
    fun onCorePending(ctx: Context, list: List<TimerInfo>) {
        val me = ctx.graph.prefs.deviceId
        val s = update(ctx) { PlacePlan.mirror(it, list, me) }
        if (s.fences.any { it.fresh }) scope.launch { runCatching { check(ctx, highAccuracy = false) } }
    }

    /**
     * automations.places (fetched after connecting, or pushed): this phone's event-automation fences on the pairing
     * [owner]. Watched with the reminders' fences, reported with timers.placeFired, never shown on the phone.
     */
    fun onCoreAutomations(ctx: Context, list: List<TimerInfo>, owner: String) {
        val me = ctx.graph.prefs.deviceId
        val client = ctx.graph.client
        // Checked under the state's lock: a pairing change after this is followed by onOwner, which clears it.
        val s = update(ctx) { if (client.owner == owner) PlacePlan.mirrorAutomations(it, list, me, owner) else PlacePlan.forOwner(it, client.owner) }
        if (s.fences.any { it.fresh }) scope.launch { runCatching { check(ctx, highAccuracy = false) } }
    }

    /** The pairing changed (or went): another PC's automation fences and their unsent reports go. */
    fun onOwner(ctx: Context, owner: String?) {
        update(ctx) { PlacePlan.forOwner(it, owner) }
    }

    // ── fixes ──

    /** Take one fix and run it through the fences. */
    suspend fun check(ctx: Context, highAccuracy: Boolean) = checkMutex.withLock {
        if (load(ctx).fences.isEmpty()) return@withLock
        val loc = PhoneLocation.fixFor(ctx, highAccuracy) ?: run {
            Log.i(TAG, "no fix for a place check")
            return@withLock
        }
        onLocation(ctx, loc)
    }

    /** A fix from anywhere (passive, a proximity wake-up's check, a phone_core_place status). */
    fun onLocation(ctx: Context, loc: Location) {
        val fix = Fix(loc.latitude, loc.longitude, if (loc.hasAccuracy()) loc.accuracy.toDouble() else 500.0, PhoneLocation.fixTime(loc))
        var fire: List<Fence> = emptyList()
        update(ctx) { s ->
            if (s.fences.isEmpty()) return@update s
            val out = PlacePlan.onFix(s, fix, System.currentTimeMillis())
            fire = out.fire
            out.state
        }
        if (fire.isEmpty()) return
        // An automation is the PC's to act on: no notice here, only the report below.
        for (f in fire) if (!f.automation) post(ctx, f)
        Log.i(TAG, "${fire.size} place fence(s) went off")
        scope.launch { runCatching { sync(ctx) } }
    }

    private fun post(ctx: Context, f: Fence) {
        val quiet = Backups.load(ctx).quiet?.let { BackupPlan.inQuietHours(it, ZonedDateTime.now()) } ?: false
        Notifications.postNotify(
            ctx,
            NotifyEvent(
                id = "place:${f.id}:${f.firedAt}",
                title = "Reminder",
                body = "${f.label} (${PlacePlan.what(f)})",
                timerId = f.id,
                conversationId = f.conversationId,
                silent = quiet,
            ),
        )
    }

    // ── to core ──

    /** Tell core what went off here. Safe to call on every connect; stops at the first sign the PC is gone. */
    suspend fun sync(ctx: Context) = syncMutex.withLock {
        val g = ctx.graph
        // The connection to the paired PC: an automation's report goes only to the pairing it came from.
        val session = g.client.connected ?: return@withLock
        for (r in PlacePlan.unsent(load(ctx), session.owner)) {
            try {
                g.client.rpc(Methods.TIMERS_PLACE_FIRED, buildJsonObject { put("id", r.id); put("at", r.at) }, 10_000, session)
            } catch (e: RpcException) {
                Log.i(TAG, "timers.placeFired refused: ${e.message}") // an older core, or the reminder is gone
            } catch (e: Exception) {
                Log.i(TAG, "timers.placeFired not sent: ${e.message}")
                return@withLock
            }
            update(ctx) { PlacePlan.sent(it, listOf(r.id to r.at)) }
        }
    }

    /** phone_core_place status: permission and a fresh fix, as JSON for core. */
    suspend fun status(ctx: Context): String {
        val a = access(ctx)
        val loc = if (a.enabled) PhoneLocation.fixFor(ctx, highAccuracy = true) else null
        loc?.let { onLocation(ctx, it) }
        val address = loc?.let { PhoneLocation.addressOf(ctx, it) }
        return buildJsonObject {
            put("enabled", a.enabled)
            put("precise", a.precise)
            put("background", a.background)
            address?.let { put("address", it) }
            if (loc != null) {
                put("fix", buildJsonObject {
                    put("lat", loc.latitude)
                    put("lon", loc.longitude)
                    if (loc.hasAccuracy()) put("accuracyM", loc.accuracy.toDouble())
                    put("at", PhoneLocation.fixTime(loc))
                })
            }
        }.toString()
    }

    // ── registrations ──

    private fun intent(ctx: Context, action: String, id: String? = null): Intent =
        Intent(ctx, PlaceReceiver::class.java).setAction(action).also { i -> id?.let { i.data = Uri.parse("jarvis-place:$it") } }

    // Mutable: the system adds the location / entering extras. The intent names our receiver explicitly.
    private fun broadcast(ctx: Context, i: Intent, flags: Int = 0): PendingIntent? =
        PendingIntent.getBroadcast(ctx, 0, i, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT or flags)

    @SuppressLint("MissingPermission")
    private fun apply(ctx: Context, s: PlaceState) {
        val lm = ctx.getSystemService(LocationManager::class.java) ?: return
        val a = access(ctx)
        val want = if (a.background) s.fences.associate { it.id to "${it.lat},${it.lon},${it.radiusM}" } else emptyMap()
        synchronized(lock) {
            for ((id, _) in registered.filterKeys { it !in want || registered[it] != want[it] }) {
                runCatching { lm.removeProximityAlert(broadcast(ctx, intent(ctx, ACTION_PROXIMITY, id))!!) }
                registered.remove(id)
            }
            for (f in s.fences) {
                val sig = want[f.id] ?: continue
                if (registered[f.id] == sig) continue
                runCatching {
                    lm.addProximityAlert(f.lat, f.lon, f.radiusM.toFloat(), -1, broadcast(ctx, intent(ctx, ACTION_PROXIMITY, f.id))!!)
                    registered[f.id] = sig
                }.onFailure { Log.w(TAG, "proximity alert not set: ${it.message}") }
            }
            val passive = broadcast(ctx, intent(ctx, ACTION_PASSIVE))!!
            if (want.isNotEmpty() && !passiveOn) {
                runCatching {
                    lm.requestLocationUpdates(LocationManager.PASSIVE_PROVIDER, 60_000L, 25f, passive)
                    passiveOn = true
                }.onFailure { Log.w(TAG, "passive updates not set: ${it.message}") }
            } else if (want.isEmpty()) {
                runCatching { lm.removeUpdates(passive) }
                passiveOn = false
            }
        }
        scheduleCheck(ctx, if (a.background) s else PlaceState())
    }

    private fun scheduleCheck(ctx: Context, s: PlaceState) {
        val am = ctx.getSystemService(AlarmManager::class.java) ?: return
        val confirming = s.fences.any { it.pending != null }
        val pi = PendingIntent.getBroadcast(
            ctx, 1, intent(ctx, ACTION_CHECK).putExtra(EXTRA_HIGH, confirming),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val at = PlacePlan.nextCheck(s, System.currentTimeMillis())
        if (at == null) {
            am.cancel(pi)
            return
        }
        try {
            // A crossing waiting to be confirmed is worth an exact wake-up; the routine look can wait for Doze.
            if (confirming && am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        } catch (e: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        }
    }

    internal fun launch(block: suspend () -> Unit) = scope.launch { runCatching { block() }.onFailure { Log.w(TAG, "place check failed", it) } }

    const val EXTRA_HIGH = "high"
}

/** The check alarm, a proximity alert, or a passive fix. */
class PlaceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Places.ACTION_PASSIVE -> {
                val loc = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(LocationManager.KEY_LOCATION_CHANGED, Location::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableExtra(LocationManager.KEY_LOCATION_CHANGED)
                loc?.let { Places.onLocation(context, it) }
            }
            Places.ACTION_PROXIMITY, Places.ACTION_CHECK -> {
                val high = intent.getBooleanExtra(Places.EXTRA_HIGH, false)
                val pending = goAsync()
                Places.launch {
                    try {
                        Places.check(context, highAccuracy = high)
                    } finally {
                        pending.finish()
                    }
                }
            }
        }
    }
}
