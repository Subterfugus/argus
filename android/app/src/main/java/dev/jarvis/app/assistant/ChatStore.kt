package dev.jarvis.app.assistant

import android.util.Log
import dev.jarvis.app.reminders.SnoozeRequest
import dev.jarvis.app.net.NotConnectedException
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConfirmRequest
import dev.jarvis.app.net.ConfirmResolved
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConversationDetail
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.ConversationSearchHit
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.PcConnection
import dev.jarvis.app.net.EventMsg
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.MessageDelta
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.MessagesRemoved
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.ProviderInfo
import dev.jarvis.app.net.ChatQueue
import dev.jarvis.app.net.QueuedMessage
import java.util.concurrent.ConcurrentHashMap
import dev.jarvis.app.net.Settings
import dev.jarvis.app.net.ToolUpdate
import dev.jarvis.app.net.WireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Client-side mirror of core's conversation state, kept current by events. Core is the
 * owner of truth; this only caches what the phone has looked at.
 */
@OptIn(FlowPreview::class)
class ChatStore(
    private val client: PcConnection,
    private val cache: ChatCache? = null,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) {
    private var owner = client.owner
    private var historyRevision = 0L
    // A cursor belongs to exactly the PC snapshot which issued it. Never use
    // a disk cache, the live stream or a held phone reply as the base.
    private data class Snapshot(val token: String, val messages: List<ChatMessage>)
    private val snapshots = mutableMapOf<String, Snapshot>()

    private val _conversations = MutableStateFlow<List<ConversationSummary>>(emptyList())
    val conversations: StateFlow<List<ConversationSummary>> = _conversations.asStateFlow()
    private val _conversationsLoaded = MutableStateFlow(false)
    val conversationsLoaded: StateFlow<Boolean> = _conversationsLoaded.asStateFlow()
    /** More (older) chats exist beyond the loaded pages (conversations.list with `before`). */
    private val _moreConversations = MutableStateFlow(false)
    val moreConversations: StateFlow<Boolean> = _moreConversations.asStateFlow()
    /** updatedAt of the oldest chat conversations.list has returned; the next page is older. */
    @Volatile private var cursor: Long? = null
    private val pageLock = Mutex()

    /** conversationId → ordered messages. Includes [LOCAL_ID] for offline exchanges asked outside any chat. */
    private val _threads = MutableStateFlow<Map<String, List<ChatMessage>>>(emptyMap())
    val threads: StateFlow<Map<String, List<ChatMessage>>> = _threads.asStateFlow()

    /** Chats whose history the phone has fetched since it last connected (the rest are reloaded when opened). */
    private val loaded: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private var lru = ThreadLru()

    /** Chats that must stay cached even when not open (one this phone is waiting on a reply in). */
    @Volatile var keepThread: (String) -> Boolean = { false }

    /** Messages waiting behind a reply that's still running, per chat (chat.queue). */
    private val _queues = MutableStateFlow<Map<String, List<QueuedMessage>>>(emptyMap())
    val queues: StateFlow<Map<String, List<QueuedMessage>>> = _queues.asStateFlow()

    /** Chats opened on this phone, most recent first (which ones the cache keeps). */
    private val opened = ArrayDeque<String>()

    /**
     * When the chats on show were saved on this phone, while they still come from that copy (the PC hasn't answered
     * conversations.list since the app started); null once they are the PC's.
     */
    private val _cachedAt = MutableStateFlow<Long?>(null)
    val cachedAt: StateFlow<Long?> = _cachedAt.asStateFlow()

    /** Chats whose messages come from the saved copy and haven't been reloaded from the PC yet. */
    private val _cachedThreads = MutableStateFlow<Set<String>>(emptySet())
    val cachedThreads: StateFlow<Set<String>> = _cachedThreads.asStateFlow()

    /** Conversation shown on the home screen. */
    private val _currentId = MutableStateFlow<String?>(null)
    val currentId: StateFlow<String?> = _currentId.asStateFlow()

    private val _confirms = MutableStateFlow<List<ConfirmRequest>>(emptyList())
    val confirms: StateFlow<List<ConfirmRequest>> = _confirms.asStateFlow()

    private val _providers = MutableStateFlow<List<ProviderInfo>>(emptyList())
    val providers: StateFlow<List<ProviderInfo>> = _providers.asStateFlow()

    /** Quick-capture lists (lists.list + lists.updated); empty on an older core. */
    private val _lists = MutableStateFlow<List<UserList>>(emptyList())
    val lists: StateFlow<List<UserList>> = _lists.asStateFlow()

    /** Pending timers, reminders and routines, soonest first (timers.list + timers.updated). */
    private val _timers = MutableStateFlow<List<TimerInfo>>(emptyList())
    val timers: StateFlow<List<TimerInfo>> = _timers.asStateFlow()

    /**
     * This phone's event-automation place fences (automations.places, fetched after connecting and pushed). Kept
     * apart from [timers] so no reminder or timer screen ever lists them. Empty on an older core.
     */
    private val _automationPlaces = MutableStateFlow<List<TimerInfo>>(emptyList())
    val automationPlaces: StateFlow<List<TimerInfo>> = _automationPlaces.asStateFlow()
    /** Bumped by every applied push and pairing change: a fetch started before one never overwrites it. */
    private var automationRev = 0L

    /** Whether the PC answers conversations.search (1.7+). null until asked after connecting. */
    private val _searchSupported = MutableStateFlow<Boolean?>(null)
    val searchSupported: StateFlow<Boolean?> = _searchSupported.asStateFlow()

    private val _settings = MutableStateFlow<Settings?>(null)
    val settings: StateFlow<Settings?> = _settings.asStateFlow()

    /** Core's full pending list, whenever it arrives (timers.list after connecting, timers.updated). */
    var onCoreTimers: ((List<TimerInfo>) -> Unit)? = null

    /** automations.places, whenever it arrives (the fetch after connecting, or a push), with the session it came on. */
    var onCoreAutomationPlaces: ((List<TimerInfo>, ConnState.Connected) -> Unit)? = null

    /** Core's lists, whenever they arrive (lists.list after connecting, lists.updated). */
    var onCoreLists: ((List<UserList>, ConnState.Connected) -> Unit)? = null

    /** calendar.updated: the calendar changed on the PC; carries its pending event alerts. */
    var onCoreCalendar: ((List<dev.jarvis.app.net.CalendarAlert>) -> Unit)? = null

    /** Fires for every event after the store has applied it (used by the assistant for turn tracking). */
    var onEvent: ((EventMsg) -> Unit)? = null

    private val _applied = MutableSharedFlow<EventMsg>(extraBufferCapacity = 64)
    /** Every event, after the store has applied it. */
    val applied: SharedFlow<EventMsg> = _applied.asSharedFlow()

    init {
        restoreCache()
        scope.launch { client.pairing.collect { resetIfChanged() } }
        scope.launch {
            client.events.collect { event ->
                event.session?.let { session ->
                    withSession(session) {
                        runCatching { apply(event) }.onFailure { e -> Log.w(TAG, "event ${event.ev}", e) }
                    }
                }
            }
        }
        scope.launch {
            client.welcome.collect { w ->
                if (w?.session != null) withSession(w.session) {
                    _settings.value = w.settings
                    // Replace, don't merge: cards resolved/expired while we were offline must disappear.
                    w.pendingConfirms?.let { _confirms.value = it }
                }
            }
        }
        scope.launch {
            client.state.collect { st ->
                resetIfChanged()
                if (st is ConnState.Connected) withSession(st) { refreshAfterConnect() }
                else if (client.connected == null) _confirms.value = emptyList()
            }
        }
    }

    // Pairing changes and applying an asynchronous result share a lock. A delayed StateFlow
    // collector must not clear a new PC's first page or allow an old response to repopulate it.
    @Synchronized
    private fun resetIfChanged() {
        val next = client.owner.takeUnless { client.state.value is ConnState.Rejected }
        if (owner == next) return
        owner = next
        historyRevision++
        applyPaging(ConversationPaging.State(emptyList(), null, false))
        _conversationsLoaded.value = false
        _currentId.value = null
        _threads.value = emptyMap()
        snapshots.clear()
        _queues.value = emptyMap()
        _confirms.value = emptyList()
        _providers.value = emptyList()
        _settings.value = null
        _lists.value = emptyList()
        _timers.value = emptyList()
        _automationPlaces.value = emptyList()
        automationRev++
        _searchSupported.value = null
        _cachedAt.value = null
        _cachedThreads.value = emptySet()
        loaded.clear()
        synchronized(opened) { opened.clear() }
        lru = ThreadLru()
        cache?.clear()
    }

    private inline fun withSession(session: ConnState.Connected, apply: () -> Unit) = synchronized(this) {
        resetIfChanged()
        if (client.connected === session && owner == session.owner) apply()
    }

    @Synchronized
    fun setCurrent(id: String?) {
        resetIfChanged()
        _currentId.value = id
        if (id != null) lru.touch(id)
        if (id != null && id != LOCAL_ID) synchronized(opened) {
            opened.remove(id)
            opened.addFirst(id)
            while (opened.size > ChatCacheRules.MAX_THREADS * 2) opened.removeLast()
        }
        if (id != null && needsLoad(id)) loadSoon(id)
    }

    /**
     * A PC chat whose history the phone hasn't fetched since connecting: it may hold only the phone's own messages
     * (a held one), or only what arrived by event after it was let go from the cache.
     */
    fun needsLoad(id: String): Boolean = id != LOCAL_ID && id !in loaded

    private fun refreshAfterConnect() {
        // Events were missed while away: each cached chat is fetched again when it's next opened.
        loaded.clear()
        scope.launch { refreshQueues() }
        scope.launch { refreshConversations() }
        scope.launch { refreshProviders() }
        scope.launch { refreshTimers() }
        scope.launch { refreshAutomationPlaces() }
        scope.launch { refreshLists() }
        scope.launch { probeSearch() }
        _currentId.value?.takeIf { it != LOCAL_ID }?.let(::loadSoon)
    }

    private fun loadSoon(id: String) {
        val session = client.connected ?: return
        scope.launch {
            // An authoritative page can remove the current chat before this coroutine gets to run.
            if (_currentId.value == id && session === client.connected) fetchThread(id, session)
        }
    }

    private fun pagingState() = ConversationPaging.State(_conversations.value, cursor, _moreConversations.value)

    private fun applyPaging(s: ConversationPaging.State) {
        cursor = s.cursor
        _moreConversations.value = s.more
        _conversations.value = s.list
    }

    suspend fun refreshConversations() {
        val session = client.connected ?: return
        runCatching {
            val params = buildJsonObject { put("limit", ConversationPaging.PAGE) }
            val res = client.rpc(Methods.CONVERSATIONS_LIST, params, session = session) ?: return
            val page = WireJson.decodeFromJsonElement(ListSerializer(ConversationSummary.serializer()), res)
            pageLock.withLock {
                withSession(session) {
                    applyPaging(ConversationPaging.firstPage(pagingState(), page))
                    if (page.size < ConversationPaging.PAGE) {
                        historyRevision++
                        val keep = page.mapTo(hashSetOf(LOCAL_ID)) { it.id }
                        _threads.update { it.filterKeys(keep::contains) }
                        _queues.update { it.filterKeys(keep::contains) }
                        _cachedThreads.update { it.intersect(keep) }
                        loaded.retainAll(keep)
                        snapshots.keys.retainAll(keep)
                        synchronized(opened) { opened.retainAll(keep) }
                        if (_currentId.value !in keep) _currentId.value = null
                    }
                    _conversationsLoaded.value = true
                    _cachedAt.value = null
                }
            }
        }.onFailure { Log.i(TAG, "conversations.list: ${it.message}") }
    }

    /** The next page of older chats. No-op while one is loading or when there are no more. */
    suspend fun loadMoreConversations() {
        val session = client.connected ?: return
        if (!pageLock.tryLock()) return
        try {
            val before = cursor ?: return
            if (!_moreConversations.value) return
            runCatching {
                val params = buildJsonObject { put("limit", ConversationPaging.PAGE); put("before", before) }
                val res = client.rpc(Methods.CONVERSATIONS_LIST, params, session = session) ?: return
                val page = WireJson.decodeFromJsonElement(ListSerializer(ConversationSummary.serializer()), res)
                withSession(session) { applyPaging(ConversationPaging.nextPage(pagingState(), page)) }
            }.onFailure { Log.i(TAG, "conversations.list (older): ${it.message}") }
        } finally {
            pageLock.unlock()
        }
    }

    suspend fun refreshProviders() {
        val session = client.connected ?: return
        runCatching {
            val res = client.rpc(Methods.PROVIDERS_LIST, session = session) ?: return
            withSession(session) { _providers.value = WireJson.decodeFromJsonElement(ListSerializer(ProviderInfo.serializer()), res) }
        }.onFailure { Log.i(TAG, "providers.list: ${it.message}") }
    }

    suspend fun refreshTimers() {
        val session = client.connected ?: return
        runCatching {
            val res = client.rpc(Methods.TIMERS_LIST, session = session) ?: return
            withSession(session) { _timers.value = WireJson.decodeFromJsonElement(ListSerializer(TimerInfo.serializer()), res).sortedBy { it.dueAt } }
            withSession(session) { onCoreTimers?.invoke(_timers.value) }
        }.onFailure { Log.i(TAG, "timers.list: ${it.message}") } // older cores don't have it
    }

    /**
     * automations.places. An older core refuses the method ("Unknown method"): that counts as none. No answer (the
     * PC went) changes nothing. A push applied while this was waiting wins.
     */
    suspend fun refreshAutomationPlaces() {
        val session = client.connected ?: return
        val rev = synchronized(this) { automationRev }
        val list = try {
            automationList(client.rpc(Methods.AUTOMATIONS_PLACES, session = session)) ?: return
        } catch (e: RpcException) {
            Log.i(TAG, "automations.places: ${e.message}") // an older core
            emptyList()
        } catch (e: Exception) {
            if (e is CancellationException) currentCoroutineContext().ensureActive() // else the request's own timeout
            Log.i(TAG, "automations.places: ${e.message}")
            return
        }
        withSession(session) { if (automationRev == rev) applyAutomationPlaces(list, session) }
    }

    private fun applyAutomationPlaces(list: List<TimerInfo>, session: ConnState.Connected) {
        _automationPlaces.value = list
        onCoreAutomationPlaces?.invoke(list, session)
    }

    suspend fun refreshLists() {
        val session = client.connected ?: return
        runCatching {
            val res = client.rpc(Methods.LISTS_LIST, session = session) ?: return
            withSession(session) { _lists.value = WireJson.decodeFromJsonElement(ListSerializer(UserList.serializer()), res) }
            withSession(session) { onCoreLists?.invoke(_lists.value, session) }
        }.onFailure { Log.i(TAG, "lists.list: ${it.message}") } // older cores don't have it
    }

    /** Asks the PC once per connection whether it has conversations.search (an empty query costs nothing). */
    private suspend fun probeSearch() {
        val session = client.connected ?: return
        try {
            client.rpc(Methods.CONVERSATIONS_SEARCH, buildJsonObject { put("query", ""); put("limit", 1) }, 10_000, session)
            withSession(session) { _searchSupported.value = true }
        } catch (e: RpcException) {
            withSession(session) { _searchSupported.value = !SearchText.isUnknownMethod(e.message) }
        } catch (e: Exception) {
            Log.i(TAG, "conversations.search probe: ${e.message}")
        }
    }

    /** Chats by what was said in them, best first (conversations.search). */
    suspend fun search(query: String, limit: Int = 30): List<ConversationSearchHit> {
        val session = client.connected ?: return emptyList()
        val res = client.rpc(Methods.CONVERSATIONS_SEARCH, buildJsonObject { put("query", query); put("limit", limit) }, session = session) ?: return emptyList()
        if (session !== client.connected) return emptyList()
        return WireJson.decodeFromJsonElement(ListSerializer(ConversationSearchHit.serializer()), res)
    }

    /** Optimistic: the item disappears at once and comes back if the PC refuses. */
    suspend fun cancelTimer(id: String) {
        val before = _timers.value
        _timers.update { list -> list.filterNot { it.id == id } }
        try {
            client.rpc(Methods.TIMERS_CANCEL, buildJsonObject { put("id", id) })
        } catch (e: Exception) {
            _timers.value = before
            throw e
        }
    }

    /** Skip one run of a repeating item (it moves to the next); core cancels a one-off. */
    suspend fun skipTimer(id: String) {
        val res = client.rpc(Methods.TIMERS_SKIP, buildJsonObject { put("id", id) }) ?: return
        val t = (res as? JsonObject)?.get("timer")?.let { WireJson.decodeFromJsonElement(TimerInfo.serializer(), it) }
        _timers.update { list -> (list.filterNot { it.id == id } + listOfNotNull(t)).sortedBy { it.dueAt } }
    }

    /** Pause a routine (a scheduled call); it's resumed on the PC. */
    suspend fun pauseTimer(id: String) {
        val res = client.rpc(Methods.TIMERS_UPDATE, buildJsonObject { put("id", id); put("paused", true) }) ?: return
        val t = WireJson.decodeFromJsonElement(TimerInfo.serializer(), res)
        _timers.update { list -> (list.filterNot { it.id == t.id } + t).sortedBy { it.dueAt } }
    }

    suspend fun snoozeTimer(request: SnoozeRequest) {
        val res = client.rpc(Methods.TIMERS_SNOOZE, request.params()) ?: return
        val t = WireJson.decodeFromJsonElement(TimerInfo.serializer(), res)
        _timers.update { list -> (list.filterNot { it.id == t.id } + t).sortedBy { it.dueAt } }
    }

    /** A reminder that went off was seen: the PC doesn't phone about it. A PC before 1.16 answers "unknown method". */
    suspend fun ackTimer(id: String) {
        client.rpc(Methods.TIMERS_ACK, buildJsonObject { put("id", id) })
    }

    /** Settle (file away) or reopen a chat. Optimistic; reverts if the PC refuses. */
    suspend fun settle(id: String, settled: Boolean) {
        val session = client.connected ?: throw NotConnectedException()
        val before = _conversations.value.firstOrNull { it.id == id }
        _conversations.update { list ->
            list.map { if (it.id == id) it.copy(settledAt = if (settled) System.currentTimeMillis() else null) else it }
        }
        try {
            client.rpc(Methods.CONVERSATIONS_SETTLE, buildJsonObject { put("id", id); put("settled", settled) }, session = session)
        } catch (e: Exception) {
            if (before != null) withSession(session) { upsertSummary(before) }
            throw e
        }
    }

    suspend fun loadThread(id: String): Boolean = fetchThread(id) != null

    /**
     * Loads a chat from the PC and returns the PC's messages (null when it couldn't). The PC stores a reply only
     * once it has finished, so an assistant message in this list is complete.
     */
    suspend fun fetchThread(id: String): List<ChatMessage>? {
        val session = client.connected ?: return null
        return fetchThread(id, session)
    }

    private suspend fun fetchThread(id: String, session: ConnState.Connected): List<ChatMessage>? = runCatching {
        val (revision, previous) = synchronized(this) {
            resetIfChanged()
            if (client.connected !== session || owner != session.owner) return null
            historyRevision to snapshots[id]
        }
        val params = buildJsonObject { put("id", id); put("syncToken", previous?.token.orEmpty()) }
        val res = client.rpc(Methods.CONVERSATIONS_GET, params, session = session) ?: return null
        val detail = WireJson.decodeFromJsonElement(ConversationDetail.serializer(), res)
        val prefix = if (detail.appended) previous?.messages ?: return null else emptyList()
        // Core orders the batch by time and insertion order. A PC clock change
        // can still place an appended message before the last saved one.
        val server = when {
            prefix.isEmpty() -> detail.messages
            detail.messages.isEmpty() -> prefix
            prefix.last().createdAt <= detail.messages.first().createdAt -> prefix + detail.messages
            else -> (prefix + detail.messages).sortedBy { it.createdAt }
        }
        withSession(session) {
            if (historyRevision != revision && _conversations.value.none { it.id == id }) return null
            if (snapshots[id] !== previous) return null // a newer response or edit won
            if (detail.syncToken == null) snapshots.remove(id)
            else snapshots[id] = Snapshot(detail.syncToken, server)
            _threads.update { it + (id to OfflineRouting.merge(server, it[id])) }
            _cachedThreads.update { it - id }
            loaded += id
            lru.touch(id)
            upsertSummary(detail.conversation)
            trim()
            return server
        }
        null
    }.getOrElse {
        Log.i(TAG, "conversations.get: ${it.message}")
        null
    }

    /** Lets go of the least recently used chats beyond the limit; never the open one or the phone's own messages. */
    @Synchronized
    private fun trim() {
        val map = _threads.value
        if (map.size <= ThreadLru.MAX) return
        val current = _currentId.value
        val victims = lru.victims(map.keys) { id ->
            id == current || id == LOCAL_ID || keepThread(id) || map[id].orEmpty().any { OfflineRouting.isLocal(it) }
        }.toSet()
        if (victims.isEmpty()) return
        _threads.update { it - victims }
        loaded.removeAll(victims)
        snapshots.keys.removeAll(victims)
    }

    // ── Waiting messages (chat.queue) ──

    private suspend fun refreshQueues() {
        val session = client.connected ?: return
        try {
            val res = client.rpc(Methods.CHAT_QUEUE, timeoutMs = 10_000, session = session) ?: return
            val all = WireJson.decodeFromJsonElement(ListSerializer(QueuedMessage.serializer()), res)
            withSession(session) { _queues.value = all.groupBy { it.conversationId }.mapValues { (_, l) -> l.sortedBy { it.createdAt } } }
        } catch (e: RpcException) {
            withSession(session) { _queues.value = emptyMap() }
        } catch (e: Exception) {
            Log.i(TAG, "chat.queue: ${e.message}")
        }
    }

    /** Takes a waiting message out of its chat's queue; it is never sent. Optimistic; comes back if the PC refuses. */
    suspend fun removeQueued(conversationId: String, id: String) {
        val session = client.connected ?: throw NotConnectedException()
        val before = _queues.value
        _queues.update { m -> m + (conversationId to m[conversationId].orEmpty().filterNot { it.id == id }) }
        try {
            client.rpc(Methods.CHAT_QUEUE_REMOVE, buildJsonObject { put("conversationId", conversationId); put("id", id) }, session = session)
        } catch (e: Exception) {
            withSession(session) { _queues.value = before }
            throw e
        }
    }

    /**
     * Sends a message restored from a backup ([QueuedMessage.restored]): the PC puts it in the sending order and says
     * so with chat.queue. Not optimistic: the PC may refuse (a message another device sent), and then nothing changes.
     */
    suspend fun releaseQueued(conversationId: String, id: String) {
        client.rpc(Methods.CHAT_QUEUE_RELEASE, buildJsonObject { put("conversationId", conversationId); put("id", id) })
    }

    suspend fun delete(id: String) {
        val session = client.connected ?: throw NotConnectedException()
        client.rpc(Methods.CONVERSATIONS_DELETE, buildJsonObject { put("id", id) }, session = session)
        withSession(session) { forgetThread(id) }
    }

    @Synchronized
    private fun forgetThread(id: String) {
        snapshots.remove(id)
        historyRevision++
        _queues.update { it - id }
        _cachedThreads.update { it - id }
        synchronized(opened) { opened.remove(id) }
        _conversations.update { list -> list.filterNot { it.id == id } }
        _threads.update { it - id }
        loaded.remove(id)
        lru.forget(id)
        if (_currentId.value == id) _currentId.value = null
    }

    /** Pin a chat to a model on the PC, or (provider null) let it follow the PC's default again. PC 1.5+. */
    suspend fun setModel(id: String, provider: String?, model: String?) {
        val session = client.connected ?: throw NotConnectedException()
        val res = client.rpc(
            Methods.CONVERSATIONS_SET_MODEL,
            buildJsonObject {
                put("id", id)
                put("provider", provider)
                put("model", model)
            },
            session = session,
        ) ?: return
        withSession(session) { upsertSummary(WireJson.decodeFromJsonElement(ConversationSummary.serializer(), res)) }
    }

    suspend fun rename(id: String, title: String) {

        val session = client.connected ?: throw NotConnectedException()
        client.rpc(Methods.CONVERSATIONS_RENAME, buildJsonObject { put("id", id); put("title", title) }, session = session)
        withSession(session) { _conversations.update { list -> list.map { if (it.id == id) it.copy(title = title) else it } } }
    }

    suspend fun respondConfirm(confirmId: String, approved: Boolean) {
        _confirms.update { list -> list.filterNot { it.confirmId == confirmId } }
        // Verify builds' fake requests never reach the PC.
        if (confirmId.startsWith(TEST_PREFIX)) {
            inject(EventMsg(ev = Events.CONFIRM_RESOLVED, data = buildJsonObject { put("confirmId", confirmId); put("approved", approved) }))
            return
        }
        client.rpc(Methods.CONFIRM_RESPOND, buildJsonObject { put("confirmId", confirmId); put("approved", approved) })
    }

    /** Hide a card locally without answering it (e.g. one only the PC can approve). */
    fun hideConfirm(confirmId: String) {
        _confirms.update { list -> list.filterNot { it.confirmId == confirmId } }
    }

    // ── Offline (on-device) exchange ──

    /**
     * A message the phone answered itself, in the thread it was asked in ([ChatMessage.conversationId]: a chat
     * from the PC, or [LOCAL_ID]). Kept when that chat is reloaded from the PC.
     */
    fun addLocal(message: ChatMessage) {
        val id = message.conversationId
        _threads.update { it + (id to (it[id].orEmpty() + message).let { l -> if (id == LOCAL_ID) l.takeLast(40) else l }) }
        lru.touch(id)
    }

    fun removeLocal(threadId: String, id: String) {
        _threads.update { map -> map[threadId]?.let { l -> map + (threadId to l.filterNot { it.id == id }) } ?: map }
    }

    // ───────────────────────────── Events ─────────────────────────────

    /** Applies an event as if the PC had sent it (verify builds' adb hooks). */
    fun inject(e: EventMsg) {
        scope.launch { runCatching { apply(e) }.onFailure { x -> Log.w(TAG, "event ${e.ev}", x) } }
    }

    private fun apply(e: EventMsg) {
        val data: JsonElement? = e.data
        when (e.ev) {
            Events.MESSAGE_CREATED, Events.MESSAGE_DONE -> data?.let {
                upsertMessage(WireJson.decodeFromJsonElement(ChatMessage.serializer(), it))
            }
            Events.MESSAGE_DELTA -> data?.let {
                val d = WireJson.decodeFromJsonElement(MessageDelta.serializer(), it)
                _threads.update { map ->
                    val list = map[d.conversationId].orEmpty()
                    val idx = list.indexOfLast { m -> m.id == d.messageId }
                    val next = if (idx >= 0) {
                        list.toMutableList().also { l -> l[idx] = l[idx].copy(text = l[idx].text + d.delta) }
                    } else {
                        list + ChatMessage(d.messageId, d.conversationId, "assistant", d.delta, System.currentTimeMillis())
                    }
                    map + (d.conversationId to next)
                }
            }
            Events.TOOL_UPDATE -> data?.let {
                val u = WireJson.decodeFromJsonElement(ToolUpdate.serializer(), it)
                _threads.update { map ->
                    val list = map[u.conversationId].orEmpty()
                    val idx = list.indexOfLast { m -> m.id == u.messageId }
                    val base = if (idx >= 0) list[idx] else ChatMessage(u.messageId, u.conversationId, "assistant", "", System.currentTimeMillis())
                    val calls = base.toolCalls.orEmpty()
                    val ci = calls.indexOfFirst { c -> c.id == u.call.id }
                    val nextCalls = if (ci >= 0) calls.toMutableList().also { c -> c[ci] = u.call } else calls + u.call
                    val updated = base.copy(toolCalls = nextCalls)
                    val next = if (idx >= 0) list.toMutableList().also { l -> l[idx] = updated } else list + updated
                    map + (u.conversationId to next)
                }
            }
            Events.CONFIRM_REQUEST -> data?.let {
                val c = WireJson.decodeFromJsonElement(ConfirmRequest.serializer(), it)
                _confirms.update { list -> list.filterNot { x -> x.confirmId == c.confirmId } + c }
            }
            Events.CONFIRM_RESOLVED -> data?.let {
                val r = WireJson.decodeFromJsonElement(ConfirmResolved.serializer(), it)
                _confirms.update { list -> list.filterNot { x -> x.confirmId == r.confirmId } }
            }
            Events.CONVERSATION_UPDATED -> data?.let { upsertSummary(WireJson.decodeFromJsonElement(ConversationSummary.serializer(), it)) }
            Events.SETTINGS_UPDATED -> data?.let { _settings.value = WireJson.decodeFromJsonElement(Settings.serializer(), it) }
            Events.MESSAGE_UPDATED -> data?.let {
                val message = WireJson.decodeFromJsonElement(ChatMessage.serializer(), it)
                if (message.role == "user") synchronized(this) { snapshots.remove(message.conversationId) }
                upsertMessage(message)
            }
            Events.MESSAGES_REMOVED -> data?.let {
                val r = WireJson.decodeFromJsonElement(MessagesRemoved.serializer(), it)
                synchronized(this) { snapshots.remove(r.conversationId) }
                val gone = r.messageIds.toSet()
                _threads.update { map ->
                    val list = map[r.conversationId] ?: return@update map
                    map + (r.conversationId to list.filterNot { m -> m.id in gone })
                }
            }
            Events.CONVERSATION_DELETED -> data?.let {
                val id = (it as? kotlinx.serialization.json.JsonObject)?.get("id")?.let { v -> (v as? kotlinx.serialization.json.JsonPrimitive)?.content }
                if (id != null) forgetThread(id)
            }
            Events.TIMERS_UPDATED -> data?.let {
                _timers.value = WireJson.decodeFromJsonElement(ListSerializer(TimerInfo.serializer()), it).sortedBy { t -> t.dueAt }
                onCoreTimers?.invoke(_timers.value)
            }
            Events.AUTOMATIONS_PLACES -> {
                val session = e.session
                val list = automationList(data)
                if (session != null && list != null) {
                    automationRev++
                    applyAutomationPlaces(list, session)
                }
            }
            Events.LISTS_UPDATED -> data?.let {
                runCatching { _lists.value = WireJson.decodeFromJsonElement(ListSerializer(UserList.serializer()), it) }
                    .onSuccess { e.session?.let { session -> onCoreLists?.invoke(_lists.value, session) } }
            }
            Events.CHAT_QUEUE -> data?.let {
                val q = WireJson.decodeFromJsonElement(ChatQueue.serializer(), it)
                _queues.update { m -> if (q.items.isEmpty()) m - q.conversationId else m + (q.conversationId to q.items) }
            }
            Events.CALENDAR_UPDATED -> data?.let {
                runCatching { WireJson.decodeFromJsonElement(dev.jarvis.app.net.CalendarUpdated.serializer(), it) }
                    .onSuccess { u -> onCoreCalendar?.invoke(u.alerts) }
            }
        }
        onEvent?.invoke(e)
        _applied.tryEmit(e)
    }

    private fun upsertMessage(m: ChatMessage) {
        _threads.update { map ->
            val list = map[m.conversationId].orEmpty()
            val idx = list.indexOfLast { it.id == m.id }
            val next = if (idx >= 0) {
                // Keep streamed tool calls (and attachments) if the final message omits them.
                list.toMutableList().also { l ->
                    l[idx] = m.copy(toolCalls = m.toolCalls ?: l[idx].toolCalls, attachments = m.attachments ?: l[idx].attachments)
                }
            } else {
                if (list.isEmpty() || list.last().createdAt <= m.createdAt) list + m else (list + m).sortedBy { it.createdAt }
            }
            map + (m.conversationId to next)
        }
        lru.touch(m.conversationId)
        // A waiting message that has now been sent leaves the queue (chat.queue says so too).
        if (m.role == "user") {
            _queues.update { q ->
                val l = q[m.conversationId] ?: return@update q
                if (l.none { it.id == m.id }) q else q + (m.conversationId to l.filterNot { it.id == m.id })
            }
        }
        // Bound memory: let go of the least recently used chats.
        trim()
        // The open chat lost its history to an earlier trim (or never had it): fetch it.
        if (m.conversationId == _currentId.value && needsLoad(m.conversationId) && client.state.value is ConnState.Connected) {
            loadSoon(m.conversationId)
        }
        // Sending a message reopens a settled chat (core does the same and confirms with conversation.updated).
        if (m.role == "user") {
            _conversations.update { list ->
                if (list.none { it.id == m.conversationId && it.settled }) list
                else list.map { if (it.id == m.conversationId) it.copy(settledAt = null) else it }
            }
        }
    }

    private fun upsertSummary(s: ConversationSummary) {
        _conversations.update { list -> (list.filterNot { it.id == s.id } + s).sortedByDescending { it.updatedAt } }
    }

    // ── The copy kept on the phone (ChatCache) ──

    private fun restoreCache() {
        val c = cache ?: return
        // Read off the main thread; whatever the PC has sent meanwhile wins over the saved copy.
        scope.launch {
            val snap = c.load() ?: return@launch
            synchronized(this@ChatStore) {
                resetIfChanged()
                if (snap.owner != owner || _conversationsLoaded.value) return@launch
                if (_conversations.value.isEmpty() && snap.conversations.isNotEmpty()) {
                    _conversations.value = snap.conversations
                    _cachedAt.value = snap.savedAt
                }
                val fresh = snap.threads.filter { it.id !in loaded && _threads.value[it.id] == null }
                _threads.update { m -> m + fresh.associate { it.id to OfflineRouting.merge(it.messages, m[it.id]) } }
                _cachedThreads.update { it + fresh.map { t -> t.id } }
                synchronized(opened) { snap.threads.forEach { if (it.id !in opened) opened.addLast(it.id) } }
                snap.threads.asReversed().forEach { lru.touch(it.id) }
                if (_cachedAt.value == null && fresh.isNotEmpty()) _cachedAt.value = snap.savedAt
            }
        }
        // Saved a few seconds after things settle (not on every streamed word).
        scope.launch {
            combine(_conversations, _threads) { _, _ -> Unit }
                .drop(1)
                .debounce(CACHE_DEBOUNCE_MS)
                .collect {
                    val (who, snapshot) = synchronized(this@ChatStore) {
                        val who = owner ?: return@collect
                        val order = synchronized(opened) { opened.toList() }
                        who to ChatCacheRules.snapshot(_conversations.value, _threads.value, order, System.currentTimeMillis())
                    }
                    c.save(snapshot, who)
                }
        }
    }

    companion object {
        /** automations.places' list (answer or event); null/absent is an empty list; null when unreadable. */
        internal fun automationList(data: JsonElement?): List<TimerInfo>? {
            if (data == null || data is JsonNull) return emptyList()
            return runCatching { WireJson.decodeFromJsonElement(ListSerializer(TimerInfo.serializer()), data) }
                .onFailure { Log.w(TAG, "automations.places unreadable: ${it.message}") }
                .getOrNull()
        }

        private const val TAG = "ChatStore"
        private const val CACHE_DEBOUNCE_MS = 3_000L
        const val LOCAL_ID = "local"
        /** Ids of verify builds' fake events start with this; nothing about them is sent to the PC. */
        const val TEST_PREFIX = "phone-test"
    }
}
