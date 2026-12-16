package dev.jarvis.app.alarms

import android.content.Context
import android.util.Log
import dev.jarvis.app.graph
import dev.jarvis.app.net.AlarmsReportResult
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.PhoneAlarmReport
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import java.util.UUID
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Android side of [AlarmLog]: the queue in SharedPreferences, and alarms.report when the PC is back in reach.
 * Only the offline assistant records here; what the PC asks the phone to do, core records itself.
 */
object PhoneAlarms {
    private const val TAG = "PhoneAlarms"
    private const val PREFS = "phone_alarms"
    private const val KEY = "state"
    private val lock = Any()
    private var cached: AlarmLogState? = null
    private val syncMutex = Mutex()

    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(ctx: Context): AlarmLogState = synchronized(lock) {
        cached ?: (
            sp(ctx).getString(KEY, null)?.let { runCatching { WireJson.decodeFromString(AlarmLogState.serializer(), it) }.getOrNull() }
                ?: AlarmLogState()
            ).also { cached = it }
    }

    fun update(ctx: Context, f: (AlarmLogState) -> AlarmLogState): AlarmLogState = synchronized(lock) {
        val prev = load(ctx)
        val next = f(prev)
        if (next != prev) {
            sp(ctx).edit().putString(KEY, WireJson.encodeToString(AlarmLogState.serializer(), next)).commit()
            cached = next
        }
        next
    }

    /** A new, unique key for one action. */
    fun newKey(): String = "ph-" + UUID.randomUUID().toString().replace("-", "").take(20)

    fun record(ctx: Context, r: PhoneAlarmReport) {
        update(ctx) { AlarmLog.add(it, r, System.currentTimeMillis()) }
    }

    /** Back in reach: hand the PC what the phone did offline. Safe on every connect. */
    suspend fun sync(ctx: Context) = syncMutex.withLock {
        val g = ctx.graph
        if (!g.client.state.value.isConnected) return@withLock
        val now = System.currentTimeMillis()
        update(ctx) { AlarmLog.prune(it, now) }
        val items = AlarmLog.toSend(load(ctx), now)
        if (items.isEmpty()) return@withLock
        try {
            val res = g.client.rpc(
                Methods.ALARMS_REPORT,
                buildJsonObject { put("items", WireJson.encodeToJsonElement(ListSerializer(PhoneAlarmReport.serializer()), items)) },
                10_000,
            )
            val used = res?.let { runCatching { WireJson.decodeFromJsonElement(AlarmsReportResult.serializer(), it) }.getOrNull() }?.used.orEmpty()
            update(ctx) { AlarmLog.reported(it, used) }
            Log.i(TAG, "reported ${used.size} of ${items.size}")
        } catch (e: RpcException) {
            // An older PC without alarms.report: nothing to retry.
            Log.i(TAG, "alarms.report: ${e.message}")
            update(ctx) { AlarmLog.reported(it, items.map { i -> i.key }) }
        } catch (e: Exception) {
            Log.i(TAG, "alarms.report not sent: ${e.message}")
        }
    }
}
