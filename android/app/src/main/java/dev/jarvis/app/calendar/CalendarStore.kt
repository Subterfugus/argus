package dev.jarvis.app.calendar

import android.content.Context
import android.util.Log
import dev.jarvis.app.data.pairingQueue
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.assistant.SearchText
import dev.jarvis.app.net.CalendarAlert
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.reminders.Backups
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Android side of [CalendarSync]: the calendar as the phone has it (saved for a window around today, so it opens
 * with the PC out of reach), changes queued and sent whenever the PC can be reached. Also hands core's pending
 * event alerts to [Backups], so they still go off when the PC is asleep.
 */
class CalendarStore(ctx: Context, private val client: CoreClient) {
    private val app = ctx.applicationContext
    private val sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val flushLock = Mutex()

    private val queue = pairingQueue(sp, CalState.serializer(), CalState()) { client.owner }
    val state: StateFlow<CalState> = queue.state

    /** Events fetched for a month outside the saved window (online only, not saved). */
    private val _extra = MutableStateFlow<Extra?>(null)

    private data class Extra(val from: Long, val to: Long, val events: List<CalendarEvent>)

    /** What the screen shows: the PC's events with this phone's unsent changes on top. */
    val events: StateFlow<List<CalendarEvent>> = combine(state, _extra) { s, x ->
        val mine = CalendarSync.view(s)
        if (x == null) mine
        else {
            val ids = mine.mapTo(HashSet()) { it.id }
            (mine + x.events.filter { (it.start < s.from || it.start >= s.to) && it.id !in ids }).sortedBy { it.start }
        }
    }.distinctUntilChanged().stateIn(scope, SharingStarted.Eagerly, CalendarSync.view(state.value))

    val pending: StateFlow<Set<String>> = state.map { CalendarSync.pending(it) }.distinctUntilChanged()
        .stateIn(scope, SharingStarted.Eagerly, CalendarSync.pending(state.value))

    private val _syncing = MutableStateFlow(false)
    val syncing: StateFlow<Boolean> = _syncing.asStateFlow()

    /** Whether the connected PC has Argus's own calendar: null = not known (or not connected), false = too old. */
    private val _pcHasCalendar = MutableStateFlow<Boolean?>(null)
    val pcHasCalendar: StateFlow<Boolean?> = _pcHasCalendar.asStateFlow()

    @Volatile private var inFlight: String? = null

    /** The server copy is current for this connection. */
    @Volatile private var fresh = false

    init {
        scope.launch {
            client.pairing.map { it?.owner }.distinctUntilChanged().collect {
                queue.select()
                fresh = false
                _pcHasCalendar.value = null
                _extra.value = null
                if (client.connected != null) flushSoon()
            }
        }
        scope.launch {
            client.state.collect { connection ->
                if (connection is ConnState.Connected) flushSoon()
                else {
                    fresh = false
                    _pcHasCalendar.value = null
                    _extra.value = null
                }
            }
        }
    }

    internal fun heldChanges() = queue.held().filterValues { it.ops.isNotEmpty() }

    internal fun discardChanges(record: String, state: CalState) = queue.discard(record, state, state.copy(ops = emptyList()))

    // ── from core ──

    /** calendar.updated: something changed on the PC (or its pending alerts did). */
    fun onCoreUpdated(alerts: List<CalendarAlert>) {
        Backups.onCoreCalendar(app, alerts)
        _pcHasCalendar.value = true
        fresh = false
        refresh?.cancel()
        // Several changes often arrive together (an edit + its alert check): fetch once.
        refresh = scope.launch {
            delay(400)
            flush()
            _extra.value?.let { fetchRange(it.from, it.to) }
        }
    }

    private var refresh: Job? = null

    // ── from the screen ──

    private fun newId() = UUID.randomUUID().toString().replace("-", "").take(16)

    private fun enqueue(op: CalOp) {
        queue.update { CalendarSync.enqueue(it, op, inFlight) }
        flushSoon()
    }

    /** A new event on Argus's calendar; returns its local id. */
    fun create(fields: CalFields): String {
        val id = CalendarSync.LOCAL + newId()
        enqueue(CalOp(newId(), CalKind.CREATE, id, fields = fields, at = System.currentTimeMillis()))
        return id
    }

    /**
     * Change [e] (the occurrence being edited). [scope] = which occurrences of a repeating event; [fields] = only
     * what changed.
     */
    fun update(e: CalendarEvent, scope: String?, fields: CalFields) {
        // Alarms and reminders on the calendar are read-only entries: never queued as event edits.
        if (e.alarm != null) return
        val id = e.eventId ?: return
        val moveBy = fields.start?.let { it - e.start }
        enqueue(CalOp(newId(), CalKind.UPDATE, id, occurrence = e.occurrence, scope = if (e.repeat != null) scope else null, fields = fields, moveBy = moveBy, at = System.currentTimeMillis()))
    }

    fun delete(e: CalendarEvent, scope: String?) {
        if (e.alarm != null) return
        val id = e.eventId ?: return
        enqueue(CalOp(newId(), CalKind.DELETE, id, occurrence = e.occurrence, scope = if (e.repeat != null) scope else null, at = System.currentTimeMillis()))
    }

    /** The screen shows [from, to): fetch it when it's outside the saved window and the PC is reachable. */
    fun ensure(from: Long, to: Long) {
        val s = state.value
        if (s.loaded && from >= s.from && to <= s.to) {
            _extra.value = null
            return
        }
        val x = _extra.value
        if (x != null && from >= x.from && to <= x.to) return
        if (!client.state.value.isConnected) return
        scope.launch { fetchRange(from, to) }
    }

    private suspend fun fetchRange(from: Long, to: Long) {
        val session = client.connected ?: return
        val res = runCatching { client.rpc(Methods.CALENDAR_EVENTS, buildJsonObject { put("from", from); put("to", to) }, 10_000, session) }.getOrNull() ?: return
        val list = runCatching { WireJson.decodeFromJsonElement(ListSerializer(CalendarEvent.serializer()), res) }.getOrNull() ?: return
        if (session === client.connected) _extra.value = Extra(from, to, list)
    }

    // ── to core ──

    fun flushSoon() {
        scope.launch { runCatching { flush() }.onFailure { Log.w(TAG, "flush", it) } }
    }

    /** The saved window: a month back, six forward. */
    private fun window(): Pair<Long, Long> {
        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        return today.minusDays(35).atStartOfDay(zone).toInstant().toEpochMilli() to today.plusDays(190).atStartOfDay(zone).toInstant().toEpochMilli()
    }

    suspend fun flush() = flushLock.withLock {
        val session = client.connected ?: return@withLock
        val id = session.owner
        if (queue.snapshot(id)?.ops?.isEmpty() == true && fresh) return@withLock
        _syncing.value = true
        try {
            if (_pcHasCalendar.value == null) probe(session)
            // Queued changes first, so the copy fetched after them already has them.
            while (_pcHasCalendar.value == true) {
                val step = CalendarSync.next(queue.snapshot(id) ?: return@withLock, System.currentTimeMillis()) ?: break
                when (step) {
                    is CalendarSync.Step.Drop -> {
                        Log.i(TAG, "dropped a ${step.op.kind}: ${step.why}")
                        queue.update(id) { CalendarSync.dropped(it, step.op) }
                    }
                    is CalendarSync.Step.Send -> {
                        inFlight = step.op.id
                        // On disk before it goes: after the app is killed, a change whose answer never came is never
                        // rewritten or dropped (CalendarSync.enqueue), and only that one answer can be missing.
                        queue.update(id, durable = true) { CalendarSync.sending(it, step.op.id) }
                        try {
                            val res = client.rpc(step.method, step.params, 10_000, session) as? JsonObject
                            val kept = res?.get("kept")?.jsonPrimitive?.content == "true"
                            val created = if (step.op.kind == CalKind.CREATE) res?.get("event")?.let(::decodeEvent) else null
                            if (kept) Log.i(TAG, "the PC changed it later and kept its version")
                            queue.update(id) { CalendarSync.applied(it, step.op, created, kept) }
                            fresh = false
                        } catch (e: RpcException) {
                            // The PC refused it (the event is gone there, or a bad value): it stays as the PC has it.
                            Log.i(TAG, "PC refused a ${step.op.kind}: ${e.message}")
                            queue.update(id) { CalendarSync.dropped(it, step.op) }
                            fresh = false
                        } catch (e: Exception) {
                            Log.i(TAG, "sync paused: ${e.message}")
                            retrySoon()
                            return@withLock
                        } finally {
                            inFlight = null
                        }
                    }
                }
            }
            if (!fresh) {
                val (from, to) = window()
                val res = try {
                    client.rpc(Methods.CALENDAR_EVENTS, buildJsonObject { put("from", from); put("to", to) }, 15_000, session)
                } catch (e: Exception) {
                    Log.i(TAG, "calendar.events: ${e.message}")
                    return@withLock
                }
                val list = res?.let { runCatching { WireJson.decodeFromJsonElement(ListSerializer(CalendarEvent.serializer()), it) }.getOrNull() } ?: return@withLock
                if (client.connected !== session) return@withLock
                fresh = true
                queue.update(id) { CalendarSync.onServer(it, list, from, to, System.currentTimeMillis()) }
            }
        } finally {
            _syncing.value = false
        }
    }

    /** calendar.alerts answers only on a PC with Argus's own calendar; its answer also feeds the backup alarms. */
    private suspend fun probe(session: ConnState.Connected) {
        try {
            val res = client.rpc(Methods.CALENDAR_ALERTS, timeoutMs = 10_000, session = session)
            val alerts = res?.let { runCatching { WireJson.decodeFromJsonElement(ListSerializer(CalendarAlert.serializer()), it) }.getOrNull() }
            if (client.connected !== session) return
            _pcHasCalendar.value = true
            if (alerts != null) Backups.onCoreCalendar(app, alerts)
        } catch (e: RpcException) {
            if (SearchText.isUnknownMethod(e.message)) _pcHasCalendar.value = false
            Log.i(TAG, "calendar.alerts: ${e.message}")
        } catch (e: Exception) {
            Log.i(TAG, "calendar.alerts: ${e.message}")
        }
    }

    private fun decodeEvent(e: JsonElement): CalendarEvent? = runCatching { WireJson.decodeFromJsonElement(CalendarEvent.serializer(), e) }.getOrNull()

    private var retry: Job? = null

    private fun retrySoon() {
        if (retry?.isActive == true) return
        retry = scope.launch {
            delay(RETRY_MS)
            if (client.state.value.isConnected) flush()
        }
    }

    private companion object {
        const val TAG = "Calendar"
        const val PREFS = "calendar_offline"
        const val RETRY_MS = 20_000L
    }
}
