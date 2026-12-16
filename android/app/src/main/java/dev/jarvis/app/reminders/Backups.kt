package dev.jarvis.app.reminders

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import dev.jarvis.app.Graph
import dev.jarvis.app.graph
import dev.jarvis.app.net.CalendarAlert
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.NotifyEvent
import dev.jarvis.app.net.QuietHours
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.TimerKinds
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.service.Notifications
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Android side of [BackupPlan]: keeps the state in SharedPreferences, holds ONE exact alarm for the earliest
 * backup, shows what the plan says to show, and tells core about it when the PC is reachable again.
 *
 * Alarm: setExactAndAllowWhileIdle, not setAlarmClock. A backup is usually cancelled (core delivers first), so it
 * mustn't put an alarm icon in the status bar or show up as the phone's "next alarm"; allow-while-idle still goes
 * off in Doze and gives the receiver a short network window to ask the PC first. Without exact-alarm access it
 * falls back to an inexact allow-while-idle alarm (Settings shows a one-line prompt).
 */
object Backups {
    private const val TAG = "Backups"
    private const val PREFS = "reminder_backup"
    private const val KEY_STATE = "state"
    private const val KEY_TEST_OFFLINE = "testOffline"

    private val lock = Any()
    private var cached: BackupState? = null
    private val syncMutex = Mutex()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(ctx: Context): BackupState = synchronized(lock) {
        cached ?: (
            sp(ctx).getString(KEY_STATE, null)
                ?.let { runCatching { WireJson.decodeFromString(BackupState.serializer(), it) }.getOrNull() }
                ?: BackupState()
            ).also { cached = it }
    }

    /** Apply [f], persist, and move the alarm to the new earliest backup. */
    fun update(ctx: Context, f: (BackupState) -> BackupState): BackupState = synchronized(lock) {
        val prev = load(ctx)
        val next = f(prev)
        if (next != prev) {
            sp(ctx).edit().putString(KEY_STATE, WireJson.encodeToString(BackupState.serializer(), next)).commit()
            cached = next
            // The home-screen widget shows the next reminder.
            dev.jarvis.app.widget.HomeWidget.changed(ctx)
        }
        schedule(ctx, next)
        next
    }

    /** After boot, an app update or a cold start: alarms don't survive a reboot or force stop. */
    fun reschedule(ctx: Context) {
        update(ctx) { BackupPlan.prune(it, System.currentTimeMillis()) }
    }

    /** Verify builds only (adb test hook): act as if the PC can't be reached, and ignore what it sends. */
    var testOffline: Boolean
        get() = sp(appCtx ?: return false).getBoolean(KEY_TEST_OFFLINE, false)
        set(v) {
            appCtx?.let { sp(it).edit().putBoolean(KEY_TEST_OFFLINE, v).commit() }
        }
    private var appCtx: Context? = null

    fun init(ctx: Context) {
        appCtx = ctx.applicationContext
        reschedule(ctx)
    }

    // ── from core ──

    /** timers.list / timers.updated. */
    fun onCorePending(ctx: Context, list: List<TimerInfo>) {
        if (testOffline) return
        update(ctx) { BackupPlan.mirror(it, list) }
    }

    /** calendar.alerts / calendar.updated: event alerts core will deliver. */
    fun onCoreCalendar(ctx: Context, alerts: List<CalendarAlert>) {
        if (testOffline) return
        update(ctx) { BackupPlan.mirrorCalendar(it, alerts) }
    }

    /** A core notice arrived. Returns false when this phone already showed it itself (drop the copy). */
    fun onCoreNotify(ctx: Context, ev: NotifyEvent): Boolean {
        if (testOffline) return true
        val s = load(ctx)
        val keys = BackupPlan.keysOf(s, ev.runKeys, ev.timerId)
        if (keys.isEmpty()) return true
        var suppress = false
        update(ctx) { st -> BackupPlan.coreNotice(st, keys).also { suppress = it.suppress }.state }
        if (suppress) Log.i(TAG, "dropped core's copy of ${keys.size} run(s) this phone already showed")
        return !suppress
    }

    fun onQuietHours(ctx: Context, q: QuietHours?) {
        update(ctx) { BackupPlan.withQuiet(it, q) }
    }

    /** Snooze pressed while the PC is out of reach: a phone-only alarm, handed to core when it's back. */
    fun snoozeLocally(ctx: Context, timerId: String, title: String, body: String, conversationId: String?, minutes: Int) {
        val kind = if (title == "Timer done") TimerKinds.TIMER else TimerKinds.REMINDER
        val label = snoozeLabel(title, body)
        val at = System.currentTimeMillis() + minutes * 60_000L
        val local = timerId.startsWith(TEST_PREFIX)
        update(ctx) {
            val s = BackupPlan.snoozeLocally(it, timerId, kind, label, conversationId, at, UUID.randomUUID().toString().take(12))
            if (local) s.copy(items = s.items.map { i -> if (i.local && i.timerId == timerId) i.copy(syncFrom = null, create = false) else i }) else s
        }
    }

    /** Verify builds only (adb hook): reminders made on the phone get [TEST_PREFIX] ids and never reach the PC. */
    @Volatile var testReminderIds = false

    /**
     * "Remind me…" while the PC is out of reach: a phone-only reminder now, handed to the PC when it's back
     * (see [sync]).
     */
    fun remindLocally(ctx: Context, label: String, at: Long) {
        val id = UUID.randomUUID().toString().replace("-", "").take(16)
        val localId = if (testReminderIds) "test-$id" else id
        update(ctx) { BackupPlan.remindLocally(it, label, at, localId) }
    }

    /** A phone-made item that must never reach the PC (adb test hook). */
    private fun isTest(item: BackupItem) = item.key.startsWith(TEST_PREFIX) || item.timerId.startsWith(TEST_PREFIX)

    /**
     * Tell core what this phone showed (timers.delivered) and hand it the offline snoozes. Safe to call on every
     * connect; stops at the first sign the connection is gone and tries again next time.
     */
    suspend fun sync(ctx: Context, g: Graph) = syncMutex.withLock {
        if (testOffline || !g.client.state.value.isConnected) return@withLock
        val all = load(ctx).acks.map { it.key }
        val test = all.filter { it.startsWith(TEST_PREFIX) }
        if (test.isNotEmpty()) update(ctx) { BackupPlan.acked(it, test) }
        val acks = all - test.toSet()
        if (acks.isNotEmpty()) {
            try {
                g.client.rpc(Methods.TIMERS_DELIVERED, buildJsonObject { put("keys", JsonArray(acks.map(::JsonPrimitive))) }, 10_000)
                update(ctx) { BackupPlan.acked(it, acks) }
            } catch (e: RpcException) {
                // An older core without timers.delivered: nothing to retry.
                Log.i(TAG, "timers.delivered: ${e.message}")
                update(ctx) { BackupPlan.acked(it, acks) }
            } catch (e: Exception) {
                Log.i(TAG, "timers.delivered not sent: ${e.message}")
                return@withLock
            }
        }
        // Reminders made on the phone: create them on the PC. The key makes a retry (an answer lost on the way
        // back) return the same reminder instead of a second one.
        for (item in BackupPlan.remindersToHandOver(load(ctx), System.currentTimeMillis())) {
            if (isTest(item)) continue
            try {
                g.client.rpc(
                    Methods.TIMERS_CREATE,
                    buildJsonObject {
                        put("kind", TimerKinds.REMINDER)
                        put("label", item.label)
                        put("at", item.dueAt)
                        put("key", item.key)
                    },
                    10_000,
                )
                update(ctx) { BackupPlan.handedOver(it, item.key) }
            } catch (e: RpcException) {
                Log.i(TAG, "core refused a phone-made reminder; keeping it on the phone: ${e.message}")
                update(ctx) { BackupPlan.handOverRefused(it, item.key) }
            } catch (e: Exception) {
                Log.i(TAG, "phone-made reminder not handed over: ${e.message}")
                return@withLock
            }
        }
        for (item in BackupPlan.snoozesToSync(load(ctx), System.currentTimeMillis())) {
            val from = item.syncFrom ?: continue
            val minutes = ((item.dueAt - System.currentTimeMillis() + 59_999) / 60_000).coerceIn(1, 1440)
            try {
                g.client.rpc(
                    Methods.TIMERS_SNOOZE,
                    buildJsonObject {
                        put("id", from)
                        put("minutes", minutes)
                        put("at", item.dueAt)
                        put("key", item.key)
                    },
                    10_000,
                )
                update(ctx) { BackupPlan.snoozeSynced(it, item.key) }
            } catch (e: RpcException) {
                Log.i(TAG, "core refused an offline snooze; keeping it on the phone: ${e.message}")
                update(ctx) { BackupPlan.snoozeRefused(it, item.key) }
            } catch (e: Exception) {
                Log.i(TAG, "offline snooze not synced: ${e.message}")
                return@withLock
            }
        }
    }

    // ── the alarm ──

    private fun alarmIntent(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
        ctx, 0, Intent(ctx, BackupAlarmReceiver::class.java).setAction(ACTION_ALARM),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun canExact(ctx: Context): Boolean = ctx.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

    private fun schedule(ctx: Context, s: BackupState) {
        val am = ctx.getSystemService(AlarmManager::class.java) ?: return
        val pi = alarmIntent(ctx)
        val at = BackupPlan.nextAlarm(s)
        if (at == null) {
            am.cancel(pi)
            return
        }
        try {
            if (am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        } catch (e: SecurityException) {
            // Exact-alarm access revoked between the check and the call.
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
        }
    }

    /** Ask the PC which runs it still holds; null = it can't be reached (within ~8 s). */
    private suspend fun probe(g: Graph, calendar: Boolean): Set<String>? {
        if (testOffline) return null
        val release = g.holdConnection()
        try {
            g.client.reconnectNow()
            withTimeoutOrNull(6_000) { g.client.state.first { it.isConnected } } ?: return null
            val res = runCatching { g.client.rpc(Methods.TIMERS_LIST, timeoutMs = 4_000) }.getOrNull() ?: return null
            val list = runCatching { WireJson.decodeFromJsonElement(ListSerializer(TimerInfo.serializer()), res) }.getOrNull() ?: return null
            val keys = list.filter { !it.paused }.mapTo(HashSet()) { BackupPlan.runKey(it.id, it.dueAt) }
            if (calendar) {
                val cal = runCatching { g.client.rpc(Methods.CALENDAR_ALERTS, timeoutMs = 4_000) }.getOrNull() ?: return null
                val alerts = runCatching { WireJson.decodeFromJsonElement(ListSerializer(CalendarAlert.serializer()), cal) }.getOrNull() ?: return null
                alerts.mapTo(keys) { it.key }
            }
            return keys
        } finally {
            release()
        }
    }

    internal suspend fun onAlarm(ctx: Context) {
        val g = ctx.graph
        val now = System.currentTimeMillis()
        val due = load(ctx).items.filter { BackupPlan.alarmAt(it) <= now }
        // Phone-only items never wait for the PC.
        val core = if (due.any { !it.local }) probe(g, calendar = due.any { it.kind == BackupPlan.CALENDAR }) else null
        var shown: List<ToShow> = emptyList()
        update(ctx) { s ->
            val out = BackupPlan.onAlarm(s, System.currentTimeMillis(), core)
            shown = out.show
            out.state
        }
        for (t in shown) post(ctx, t)
        Log.i(TAG, "alarm: ${due.size} due, ${shown.size} shown, PC ${if (core == null) "unreachable" else "reachable"}")
        if (core != null) runCatching { sync(ctx, g) }
    }

    private fun post(ctx: Context, t: ToShow) {
        val i = t.item
        if (i.kind == BackupPlan.CALENDAR) {
            // Same text as core's calendar alert; nothing to snooze.
            var body = i.body.orEmpty()
            if (t.lateFrom != null) body = (body + " (missed while Argus was off)").trim()
            Notifications.postNotify(ctx, NotifyEvent(id = "phone:${i.key}", title = i.label.ifBlank { "Calendar" }, body = body, silent = t.silent), fromPhone = true)
            return
        }
        val title = if (i.kind == TimerKinds.TIMER) "Timer done" else "Reminder"
        var body = if (i.kind == TimerKinds.TIMER) (if (i.label.isNotBlank() && i.label != "Timer") "${i.label} — time's up." else "Time's up.") else i.label
        if (t.lateFrom != null) body += " (due ${android.text.format.DateFormat.getTimeFormat(ctx).format(java.util.Date(t.lateFrom))})"
        Notifications.postNotify(
            ctx,
            NotifyEvent(id = "phone:${i.key}", title = title, body = body, timerId = i.timerId, conversationId = i.conversationId, silent = t.silent),
            fromPhone = true,
        )
    }

    /** For the verify-build test hook. */
    internal fun launch(block: suspend () -> Unit) = scope.launch { block() }

    const val ACTION_ALARM = "dev.jarvis.app.action.REMINDER_BACKUP"
    /** Ids from the adb test hook: never sent to core. */
    const val TEST_PREFIX = "phone-test"
    /** Notification ids of reminders made on this phone ("remind me…" offline, tests): the PC doesn't know them. */
    const val PHONE_PREFIX = "phone-"
    /** Core's note on a late reminder; a PC from before the rename says "Jarvis" there. */
    private val LATE_NOTE = Regex("""\s*\((due [^)]*|missed while (?:Argus|Jarvis) was off)\)$""")

    /** What a snoozed reminder is called: its own words without the late note, else its title. */
    internal fun snoozeLabel(title: String, body: String): String = body.replace(LATE_NOTE, "").trim().ifBlank { title }
}

/** The backup alarm went off. */
class BackupAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Backups.ACTION_ALARM) return
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                Backups.onAlarm(context)
            } catch (e: Exception) {
                Log.w("Backups", "alarm failed", e)
                Backups.reschedule(context)
            } finally {
                pending.finish()
            }
        }
    }
}
