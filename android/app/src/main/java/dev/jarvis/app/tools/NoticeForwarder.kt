package dev.jarvis.app.tools

import android.content.Context
import android.util.Log
import dev.jarvis.app.graph
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.NoticeSettings
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Hands new notifications that pass [NoticeFilter] to the PC (notices.phone), plus dismissals of ones it
 * sent and the Do Not Disturb state. A short debounce batches a burst; nothing is stored on disk except the
 * PC's notice settings (so filtering works before the first connection of the day).
 */
object NoticeForwarder {
    private const val TAG = "NoticeForwarder"
    private const val MAX_PENDING = 50
    private const val DEBOUNCE_MS = 3_000L
    private const val PREFS = "jarvis.notices"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Mutex()
    private val pending = ArrayDeque<JsonObject>()
    private val removed = LinkedHashSet<String>()
    /** Keys sent to the PC (only their dismissals matter). */
    private val sent = LinkedHashSet<String>()
    @Volatile private var dnd: Boolean? = null
    @Volatile private var dndSent: Boolean? = null
    @Volatile private var cached: NoticeSettings? = null
    private var job: Job? = null

    /** The PC's notice settings: the live ones when connected, else the last ones seen. */
    fun settings(ctx: Context): NoticeSettings? {
        ctx.graph.store.settings.value?.notices?.let { return it }
        cached?.let { return it }
        val raw = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("settings", null) ?: return null
        return runCatching { WireJson.decodeFromString(NoticeSettings.serializer(), raw) }.getOrNull()?.also { cached = it }
    }

    /** Called whenever the PC's settings arrive. */
    fun rememberSettings(ctx: Context, s: NoticeSettings?) {
        if (s == null || s == cached) return
        cached = s
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("settings", WireJson.encodeToString(NoticeSettings.serializer(), s)).apply()
    }

    fun posted(ctx: Context, key: String, pkg: String, app: String, title: String, text: String, postedAt: Long, category: String?, conversation: String?) {
        if (!NoticeFilter.shouldForward(settings(ctx), pkg, app, category, title, text)) return
        val item = buildJsonObject {
            put("key", key.take(300))
            put("pkg", pkg)
            put("app", app.take(60))
            put("title", title.take(200))
            put("text", text.take(600))
            put("postedAt", postedAt)
            category?.let { put("category", it) }
            conversation?.takeIf { it.isNotBlank() }?.let { put("conversation", it.take(80)) }
        }
        synchronized(pending) {
            pending.addLast(item)
            while (pending.size > MAX_PENDING) pending.removeFirst()
        }
        schedule(ctx)
    }

    fun removed(ctx: Context, key: String) {
        val known = synchronized(sent) { sent.remove(key) }
        if (!known) return
        synchronized(removed) { removed.add(key) }
        schedule(ctx)
    }

    fun dnd(ctx: Context, on: Boolean) {
        dnd = on
        if (on != dndSent && NoticeFilter.anyEnabled(settings(ctx))) schedule(ctx)
    }

    /** The phone just connected: send whatever is waiting. */
    fun onConnected(ctx: Context) {
        dnd = JarvisNotificationListener.currentDnd() ?: dnd
        val waiting = synchronized(pending) { pending.isNotEmpty() } || synchronized(removed) { removed.isNotEmpty() }
        if (waiting || (dnd != null && dnd != dndSent && NoticeFilter.anyEnabled(settings(ctx)))) schedule(ctx)
    }

    private fun schedule(ctx: Context) {
        val app = ctx.applicationContext
        synchronized(this) {
            if (job?.isActive == true) return
            job = scope.launch {
                delay(DEBOUNCE_MS)
                flush(app)
            }
        }
    }

    private suspend fun flush(ctx: Context) = lock.withLock {
        val items = synchronized(pending) { pending.toList() }
        val gone = synchronized(removed) { removed.toList() }
        val dndNow = dnd
        if (items.isEmpty() && gone.isEmpty() && dndNow == dndSent) return@withLock
        val g = ctx.graph
        val release = g.holdConnection()
        try {
            g.client.reconnectNow()
            withTimeoutOrNull(8_000) { g.client.state.first { it.isConnected } } ?: return@withLock
            val params = buildJsonObject {
                if (items.isNotEmpty()) put("items", JsonArray(items))
                if (gone.isNotEmpty()) put("removed", JsonArray(gone.map(::JsonPrimitive)))
                dndNow?.let { put("dnd", it) }
            }
            try {
                g.client.rpc(Methods.NOTICES_PHONE, params, 10_000)
            } catch (e: RpcException) {
                Log.i(TAG, "notices.phone refused: ${e.message}") // an older PC: drop, don't retry forever
            }
            synchronized(pending) { repeat(items.size.coerceAtMost(pending.size)) { pending.removeFirst() } }
            synchronized(removed) { removed.removeAll(gone.toSet()) }
            synchronized(sent) {
                for (it in items) (it["key"] as? JsonPrimitive)?.content?.let(sent::add)
                while (sent.size > 300) sent.remove(sent.first())
            }
            dndSent = dndNow
        } catch (e: Exception) {
            Log.i(TAG, "notices.phone not sent: ${e.message}") // kept; sent on the next connection
        } finally {
            release()
        }
    }
}
