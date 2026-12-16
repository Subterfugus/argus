package dev.jarvis.app.tools

import android.content.Context
import android.util.Log
import dev.jarvis.app.graph
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.RpcException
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
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Which notifications are card and bank alerts for the PC's money ledger (core/src/money). Separate from
 * [NoticeFilter], which never lets banking out: these go only to money.phone, and only while the PC's
 * Settings.money.phoneIntake is on. Codes and sign-in messages never go.
 */
object MoneyFilter {
    private val CODE = Regex(
        "\\b(one[- ]?time (pass)?code|verification code|security code|otp|passcode|sign[- ]?in code|log[- ]?in code|2fa|your code is|code:\\s*\\d)",
        RegexOption.IGNORE_CASE,
    )
    private val AMOUNT = Regex("([\$£€]\\s?\\d)|(\\b(USD|GBP|EUR|CAD|AUD)\\s?\\d)|(\\d\\s?(USD|GBP|EUR|CAD|AUD)\\b)")
    private val MONEY_WORDS = Regex(
        "\\b(purchase|spent|charged?|transaction|authori[sz]|card|debit|credit|refund|deposit|payment|paid|withdrawal|transfer)",
        RegexOption.IGNORE_CASE,
    )

    fun isMoneyAlert(title: String, text: String): Boolean {
        val all = "$title\n$text"
        if (CODE.containsMatchIn(all)) return false
        return AMOUNT.containsMatchIn(all) && MONEY_WORDS.containsMatchIn(all)
    }
}

/** Forwards card and bank alerts to the PC (money.phone) with a short debounce; nothing is stored on disk. */
object MoneyForwarder {
    private const val TAG = "MoneyForwarder"
    private const val MAX_PENDING = 50
    private const val DEBOUNCE_MS = 3_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Mutex()
    private val pending = ArrayDeque<JsonObject>()
    private var job: Job? = null

    private fun enabled(ctx: Context): Boolean = ctx.graph.store.settings.value?.money?.phoneIntake == true

    fun posted(ctx: Context, key: String, pkg: String, app: String, title: String, text: String, postedAt: Long) {
        if (!enabled(ctx) || !MoneyFilter.isMoneyAlert(title, text)) return
        val item = buildJsonObject {
            put("key", key.take(300))
            put("pkg", pkg)
            put("app", app.take(60))
            put("title", title.take(200))
            put("text", text.take(1000))
            put("postedAt", postedAt)
        }
        synchronized(pending) {
            pending.addLast(item)
            while (pending.size > MAX_PENDING) pending.removeFirst()
        }
        val app2 = ctx.applicationContext
        synchronized(this) {
            if (job?.isActive == true) return
            job = scope.launch {
                delay(DEBOUNCE_MS)
                flush(app2)
            }
        }
    }

    private suspend fun flush(ctx: Context) = lock.withLock {
        val items = synchronized(pending) { pending.toList() }
        if (items.isEmpty()) return@withLock
        val g = ctx.graph
        val release = g.holdConnection()
        try {
            g.client.reconnectNow()
            withTimeoutOrNull(8_000) { g.client.state.first { it.isConnected } } ?: return@withLock
            try {
                g.client.rpc(Methods.MONEY_PHONE, buildJsonObject { put("items", JsonArray(items)) }, 15_000)
            } catch (e: RpcException) {
                Log.i(TAG, "money.phone refused: ${e.message}") // an older PC: drop
            }
            synchronized(pending) { repeat(items.size.coerceAtMost(pending.size)) { pending.removeFirst() } }
        } catch (e: Exception) {
            Log.i(TAG, "money.phone not sent: ${e.message}") // kept for the next try
        } finally {
            release()
        }
    }
}
