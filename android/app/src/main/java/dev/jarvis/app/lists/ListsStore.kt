package dev.jarvis.app.lists

import android.content.Context
import android.util.Log
import dev.jarvis.app.assistant.SearchText
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Android side of [ListSync]: the lists as the phone has them (saved, so they open with the PC out of reach),
 * changes queued and sent to the PC whenever it can be reached.
 */
class ListsStore(ctx: Context, private val client: CoreClient) {
    private val sp = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private val flushLock = Mutex()

    private val _state = MutableStateFlow(load())
    val state: StateFlow<ListsState> = _state.asStateFlow()

    /** What the screen shows: the PC's lists with this phone's unsent changes on top. */
    val lists: StateFlow<List<UserList>> = _state.map { ListSync.view(it) }.distinctUntilChanged()
        .stateIn(scope, SharingStarted.Eagerly, ListSync.view(_state.value))

    /** Sending a change right now. */
    private val _syncing = MutableStateFlow(false)
    val syncing: StateFlow<Boolean> = _syncing.asStateFlow()

    /** Whether the connected PC has lists: null = not known yet (or not connected), false = its Argus is too old. */
    private val _pcHasLists = MutableStateFlow<Boolean?>(null)
    val pcHasLists: StateFlow<Boolean?> = _pcHasLists.asStateFlow()

    /** The op being sent: never coalesced away while its answer is on the way. */
    @Volatile private var inFlight: String? = null

    /** The server copy is current for this connection (lists.list answered, or an event since connecting). */
    @Volatile private var fresh = false

    init {
        scope.launch {
            client.state.map { it.isConnected }.distinctUntilChanged().collect { connected ->
                if (connected) {
                    flushSoon() // fetch the PC's lists (or learn it has none) and send what's queued
                } else {
                    fresh = false
                    _pcHasLists.value = null
                }
            }
        }
    }

    private fun load(): ListsState = sp.getString(KEY, null)
        ?.let { runCatching { WireJson.decodeFromString(ListsState.serializer(), it) }.getOrNull() }
        ?: ListsState()

    /** [durable]: on disk before this returns (commit), not in the background (apply), which a killed app can lose. */
    private fun update(durable: Boolean = false, f: (ListsState) -> ListsState): ListsState = synchronized(lock) {
        val prev = _state.value
        val next = f(prev)
        if (next != prev) {
            _state.value = next
            val e = sp.edit().putString(KEY, WireJson.encodeToString(ListsState.serializer(), next))
            if (durable) e.commit() else e.apply()
        }
        next
    }

    // ── from core ──

    /** lists.list after connecting, or lists.updated. */
    fun onServer(lists: List<UserList>) {
        if (testOffline) return
        fresh = true
        _pcHasLists.value = true
        update { ListSync.onServer(it, lists, System.currentTimeMillis()) }
        if (_state.value.ops.isNotEmpty()) flushSoon()
    }

    // ── from the screen ──

    private fun newId() = UUID.randomUUID().toString().replace("-", "").take(16)

    private fun queue(op: ListOp) {
        update { ListSync.enqueue(it, op, inFlight) }
        flushSoon()
    }

    /** Add [text] to [listId]. False when it's already open on that list. */
    fun add(listId: String, text: String): Boolean {
        val before = _state.value
        queue(ListOp(newId(), OpKind.ADD, listId, itemId = ListSync.LOCAL + newId(), text = text, at = System.currentTimeMillis()))
        return _state.value != before
    }

    fun setDone(listId: String, itemId: String, done: Boolean) =
        queue(ListOp(newId(), OpKind.DONE, listId, itemId = itemId, done = done, at = System.currentTimeMillis()))

    fun edit(listId: String, itemId: String, text: String) =
        queue(ListOp(newId(), OpKind.TEXT, listId, itemId = itemId, text = text, at = System.currentTimeMillis()))

    fun remove(listId: String, itemId: String) =
        queue(ListOp(newId(), OpKind.REMOVE, listId, itemId = itemId, at = System.currentTimeMillis()))

    fun clearDone(listId: String) {
        update { ListSync.clearDone(it, listId, System.currentTimeMillis(), ::newId, inFlight) }
        flushSoon()
    }

    /** A new list; returns its id (the existing one when a list of that name is already there). */
    fun create(name: String): String? {
        val n = name.replace(Regex("\\s+"), " ").trim().take(60)
        if (n.isEmpty()) return null
        lists.value.firstOrNull { it.name.equals(n, ignoreCase = true) }?.let { return it.id }
        val id = ListSync.LOCAL + newId()
        queue(ListOp(newId(), OpKind.CREATE, id, name = n, at = System.currentTimeMillis()))
        return id
    }

    // ── to core ──

    fun flushSoon() {
        scope.launch { runCatching { flush() }.onFailure { Log.w(TAG, "flush", it) } }
    }

    /** Send the queue in order. Stops at the first sign the PC can't be reached; the rest waits for next time. */
    suspend fun flush() = flushLock.withLock {
        if (testOffline || !client.state.value.isConnected) return@withLock
        // Nothing queued and the copy is current: nothing to do. (Not current: refresh it, e.g. after the hook.)
        if (_state.value.ops.isEmpty() && fresh) return@withLock
        _syncing.value = true
        try {
            if (!fresh) {
                val res = try {
                    client.rpc(Methods.LISTS_LIST, timeoutMs = 10_000)
                } catch (e: RpcException) {
                    Log.i(TAG, "lists.list: ${e.message}") // an older core without lists: nothing to sync to
                    if (SearchText.isUnknownMethod(e.message)) _pcHasLists.value = false
                    return@withLock
                } catch (e: Exception) {
                    return@withLock
                }
                val lists = res?.let { runCatching { WireJson.decodeFromJsonElement(ListSerializer(UserList.serializer()), it) }.getOrNull() } ?: return@withLock
                fresh = true
                _pcHasLists.value = true
                update { ListSync.onServer(it, lists, System.currentTimeMillis()) }
            }
            while (true) {
                if (testOffline) return@withLock
                val step = ListSync.next(_state.value, System.currentTimeMillis()) ?: break
                when (step) {
                    is ListSync.Step.Drop -> {
                        Log.i(TAG, "dropped a ${step.op.kind}: ${step.why}")
                        update { ListSync.dropped(it, step.op) }
                    }
                    is ListSync.Step.Send -> {
                        inFlight = step.op.id
                        // On disk before it goes: after the app is killed, a change whose answer never came is never
                        // rewritten or dropped (ListSync.enqueue), and only that one answer can be missing.
                        update(durable = true) { ListSync.sending(it, step.op.id) }
                        try {
                            val res = client.rpc(step.method, step.params, 10_000)
                            val list = if (step.method == Methods.LISTS_REMOVE) null else res?.let { decodeList(it) }
                            val kept = step.method == Methods.LISTS_REMOVE && (res as? JsonObject)?.get("kept")?.jsonPrimitive?.content == "true"
                            update { ListSync.applied(it, step.op, list, removed = !kept) }
                        } catch (e: RpcException) {
                            // The PC refused it (the item or list is gone there): it stays gone.
                            Log.i(TAG, "PC refused a ${step.op.kind}: ${e.message}")
                            update { ListSync.dropped(it, step.op) }
                        } catch (e: Exception) {
                            // No answer (a timeout, or the connection dropped): try again shortly while connected;
                            // a reconnect also sends the rest.
                            Log.i(TAG, "sync paused: ${e.message}")
                            retrySoon()
                            return@withLock
                        } finally {
                            inFlight = null
                        }
                    }
                }
            }
        } finally {
            _syncing.value = false
        }
    }

    private var retry: kotlinx.coroutines.Job? = null

    private fun retrySoon() {
        if (retry?.isActive == true) return
        retry = scope.launch {
            kotlinx.coroutines.delay(RETRY_MS)
            if (client.state.value.isConnected) flush()
        }
    }

    private fun decodeList(e: kotlinx.serialization.json.JsonElement): UserList? =
        runCatching { WireJson.decodeFromJsonElement(UserList.serializer(), e) }.getOrNull()

    private val _testOffline = MutableStateFlow(sp.getBoolean(KEY_TEST_OFFLINE, false))

    /** Verify builds only (adb hook): act as if the PC can't be reached, and ignore what it sends. */
    val testOfflineFlow: StateFlow<Boolean> = _testOffline.asStateFlow()
    var testOffline: Boolean
        get() = _testOffline.value
        set(v) {
            sp.edit().putBoolean(KEY_TEST_OFFLINE, v).commit()
            _testOffline.value = v
            if (!v) {
                fresh = false
                flushSoon()
            }
        }

    /** Verify builds only: forget the saved copy and the queue. */
    internal fun resetForTest(s: ListsState = ListsState()) {
        update { s }
    }

    private companion object {
        const val TAG = "Lists"
        const val PREFS = "lists_offline"
        const val KEY = "state"
        const val KEY_TEST_OFFLINE = "testOffline"
        const val RETRY_MS = 20_000L
    }
}
