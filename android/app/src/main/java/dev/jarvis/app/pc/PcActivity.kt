package dev.jarvis.app.pc

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log
import dev.jarvis.app.MainActivity
import dev.jarvis.app.R
import dev.jarvis.app.graph
import dev.jarvis.app.net.BrowserJobState
import dev.jarvis.app.net.ComputerUseState
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.service.Notifications
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * What the PC is doing that the phone should know about (1.15, for 1.14's PC features):
 *  - Argus using the PC's screen (`computer.state`): an ongoing notification with Stop, and a quiet line at the top
 *    of the app (PcLine); both go when the task ends or the connection drops.
 *  - the PC's own always-on listening (welcome / `voice.state`), shown in Settings → Voice. Switching it stays at the
 *    PC (core's `voice.alwaysOn` is desktop-only).
 *  - a browser job in Argus's browser on the PC (`browser.job`, 1.19): the same kind of notification and line, with
 *    Stop (`browser.stop`). Before it a job started from the phone showed only its chat line.
 * A core before 1.15 sends phones neither event nor answers `computer.state`: nothing shows, nothing breaks (one
 * before 1.19 likewise for `browser.job`).
 */
class PcActivity(private val app: Context, private val client: CoreClient, private val scope: CoroutineScope) {
    private val _computer = MutableStateFlow<ComputerUseState?>(null)
    /** The task Argus is doing on the PC's screen, or null. */
    val computer: StateFlow<ComputerUseState?> = _computer.asStateFlow()

    private val _browser = MutableStateFlow<BrowserJobState?>(null)
    /** The browser job running on the PC, or null. */
    val browser: StateFlow<BrowserJobState?> = _browser.asStateFlow()

    private val _pcAlwaysOn = MutableStateFlow(false)
    /** The PC's always-on listening is on. */
    val pcAlwaysOn: StateFlow<Boolean> = _pcAlwaysOn.asStateFlow()

    fun start() {
        scope.launch {
            client.events.collect { ev ->
                when (ev.ev) {
                    Events.COMPUTER_STATE -> onComputer(ev.data?.takeIf { it !is JsonNull }?.let { runCatching { WireJson.decodeFromJsonElement(ComputerUseState.serializer(), it) }.getOrNull() })
                    Events.BROWSER_JOB -> onBrowser(ev.data?.takeIf { it !is JsonNull }?.let { runCatching { WireJson.decodeFromJsonElement(BrowserJobState.serializer(), it) }.getOrNull() })
                    Events.VOICE_STATE -> (ev.data as? JsonObject)?.get("alwaysOn")?.jsonPrimitive?.booleanOrNull?.let { _pcAlwaysOn.value = it }
                }
            }
        }
        scope.launch { client.welcome.collect { w -> if (w != null) _pcAlwaysOn.value = w.alwaysOn == true } }
        scope.launch {
            client.state.map { it is ConnState.Connected }.distinctUntilChanged().collect { up ->
                if (up) catchUp() else {
                    // Out of reach: what's shown can't be trusted (or stopped) any more.
                    onComputer(null)
                    onBrowser(null)
                    _pcAlwaysOn.value = false
                }
            }
        }
        scope.launch {
            combine(_computer, client.state) { c, s -> c.takeIf { s is ConnState.Connected } }.distinctUntilChanged().collect { c ->
                if (c != null) Notifications.postComputer(app, c, pcName()) else Notifications.clearComputer(app)
            }
        }
        scope.launch {
            combine(_browser, client.state) { b, s -> b.takeIf { s is ConnState.Connected } }.distinctUntilChanged().collect { b ->
                if (b != null) Notifications.postBrowserJob(app, b, pcName()) else Notifications.clearBrowserJob(app)
            }
        }
    }

    /** A task already running when the phone connects (cores before 1.15 refuse phones this; nothing shows). */
    private suspend fun catchUp() {
        runCatching { client.rpc(Methods.COMPUTER_STATE) }
            .onSuccess { res -> onComputer(res?.takeIf { it !is JsonNull }?.let { runCatching { WireJson.decodeFromJsonElement(ComputerUseState.serializer(), it) }.getOrNull() }) }
            .onFailure { Log.i(TAG, "computer.state: ${it.message}") }
        runCatching { client.rpc(Methods.BROWSER_JOB) }
            .onSuccess { res -> onBrowser(res?.takeIf { it !is JsonNull }?.let { runCatching { WireJson.decodeFromJsonElement(BrowserJobState.serializer(), it) }.getOrNull() }) }
            .onFailure { Log.i(TAG, "browser.job: ${it.message}") }
    }

    private fun onBrowser(s: BrowserJobState?) {
        _browser.value = s?.takeIf { it.active }
    }

    /** Stop on the browser notification or the in-app line (`browser.stop`, any client); the job reports where it got to. */
    suspend fun stopBrowser() {
        val res = client.rpc(Methods.BROWSER_STOP, buildJsonObject { put("reason", "you pressed Stop on your phone") }, STOP_TIMEOUT_MS)
        val stopped = (res as? JsonObject)?.get("stopped")?.jsonPrimitive?.booleanOrNull ?: false
        Log.i(TAG, "browser.stop: stopped=$stopped")
        if (!stopped) onBrowser(null)
    }

    private fun onComputer(s: ComputerUseState?) {
        _computer.value = s?.takeIf { it.active }
    }

    /**
     * Stop on the notification or the in-app line (`computer.stop` accepts any client). The task ends at its next
     * step and core says so with `computer.state`; with nothing running any more, the line goes at once.
     */
    suspend fun stop() {
        val res = client.rpc(Methods.COMPUTER_STOP, buildJsonObject { put("reason", "you pressed Stop on your phone") }, STOP_TIMEOUT_MS)
        val stopped = (res as? JsonObject)?.get("stopped")?.jsonPrimitive?.booleanOrNull ?: false
        Log.i(TAG, "computer.stop: stopped=$stopped")
        if (!stopped) onComputer(null)
    }

    fun pcName(): String = (client.state.value as? ConnState.Connected)?.desktopName?.ifBlank { null } ?: "your PC"

    private companion object {
        const val TAG = "PcActivity"
        /** Core answers Stop at once. The notification's receiver runs under goAsync (about 10 s before Android calls
         *  it stuck), and the default 20 s wait would outlast that; a PC that hasn't answered in 8 s is told as such. */
        const val STOP_TIMEOUT_MS = 8_000L
    }
}

/** Pure: the notification's and the in-app line's wording. */
object ComputerUseText {
    fun title(pc: String): String = if (pc == "your PC") "Argus is using your PC's screen" else "Argus is using $pc's screen"

    /** "Step 4 · Rename the photos in Downloads", or "Waiting for your OK · …" while a card waits. The progress leads
     *  so a narrow line that cuts the task short still shows it. */
    fun detail(s: ComputerUseState): String {
        val task = s.task.trim().replace(Regex("\\s+"), " ").replaceFirstChar { it.uppercase() }.ifBlank { "A task" }
        val where = when {
            s.phase == "asking" -> "Waiting for your OK"
            s.steps <= 0 -> "Starting"
            else -> "Step ${s.steps}"
        }
        return "$where · $task"
    }
}

/** Pure: the browser job's wording (1.19). */
object BrowserJobText {
    fun title(pc: String, s: BrowserJobState): String {
        val where = if (pc == "your PC") "your PC's browser" else "$pc's browser"
        return if (s.more > 0) "Argus is doing ${s.more + 1} jobs in $where" else "Argus is working in $where"
    }

    /** "Step 3 · Book a table for two", the progress first (as [ComputerUseText.detail]). */
    fun detail(s: BrowserJobState): String {
        val task = s.task.trim().replace(Regex("\\s+"), " ").replaceFirstChar { it.uppercase() }.ifBlank { "A job" }
        return "${if (s.steps <= 0) "Starting" else "Step ${s.steps}"} · $task"
    }

    /** The step in words, for the expanded notification ("Clicking “Book a table”"), or null. */
    fun step(s: BrowserJobState): String? = s.step?.trim()?.replace(Regex("\\s+"), " ")?.ifBlank { null }

    /** Stop didn't reach the PC: what to do there instead. Take over is the built-in browser's; Argus's Chrome has
     *  none, so there it's stopping the reply. [browser] null (the job is no longer known) says the latter too. */
    fun stopFailed(browser: String?): String =
        if (browser == "app") "Your PC didn't answer. Press Take over in Argus's browser there."
        else "Your PC didn't answer. Stop the reply in Argus on your PC."
}

/** Stop on the browser job's notification (1.19). */
class BrowserStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_STOP) return
        val pending = goAsync()
        val g = context.graph
        // Read now: a Stop fails mostly because the connection went, which also clears the job.
        val kind = g.pc.browser.value?.browser
        g.pcScope.launch {
            val ok = runCatching { g.pc.stopBrowser() }.onFailure { Log.w("PcActivity", "browser.stop from the notification: ${it.message}") }.isSuccess
            if (!ok) Notifications.computerStopFailed(context, BrowserJobText.stopFailed(kind))
            pending.finish()
        }
    }

    companion object {
        const val ACTION_STOP = "dev.jarvis.app.action.BROWSER_STOP"

        fun intent(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
            ctx, 7_011, Intent(ctx, BrowserStopReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}

internal object BrowserJobNotice {
    const val ID = 7_010

    fun build(ctx: Context, s: BrowserJobState, pc: String, channel: String, color: Int): Notification {
        val open = s.conversationId?.takeIf { it.isNotBlank() }?.let { Notifications.openConversation(ctx, it, 7_012) }
            ?: PendingIntent.getActivity(
                ctx, 7_013, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        val detail = BrowserJobText.detail(s)
        val b = Notification.Builder(ctx, channel)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle(BrowserJobText.title(pc, s))
            .setContentText(detail)
            .setColor(color)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_STATUS)
            .setGroup("pc-browser") // apart from the connection notification and the screen one
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "Stop", BrowserStopReceiver.intent(ctx)).build())
        BrowserJobText.step(s)?.let { b.setStyle(Notification.BigTextStyle().bigText("$detail\n$it")) }
        return b.build()
    }
}

/** Stop on the "using your PC's screen" notification. */
class ComputerStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_STOP) return
        val pending = goAsync()
        val g = context.graph
        g.pcScope.launch {
            val ok = runCatching { g.pc.stop() }.onFailure { Log.w("PcActivity", "computer.stop from the notification: ${it.message}") }.isSuccess
            if (!ok) Notifications.computerStopFailed(context)
            pending.finish()
        }
    }

    companion object {
        const val ACTION_STOP = "dev.jarvis.app.action.COMPUTER_STOP"

        fun intent(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
            ctx, 7_001, Intent(ctx, ComputerStopReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}

/** The notification itself (kept here so Notifications.kt only gains a channel and two calls). */
internal object ComputerNotice {
    const val ID = 7_000

    fun build(ctx: Context, s: ComputerUseState, pc: String, channel: String, color: Int): Notification {
        val open = s.conversationId?.takeIf { it.isNotBlank() }?.let { Notifications.openConversation(ctx, it, 7_002) }
            ?: PendingIntent.getActivity(
                ctx, 7_003, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        return Notification.Builder(ctx, channel)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setContentTitle(ComputerUseText.title(pc))
            .setContentText(ComputerUseText.detail(s))
            .setColor(color)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_STATUS)
            .setGroup("pc-screen") // its own group, so it isn't bundled with the connection notification
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "Stop", ComputerStopReceiver.intent(ctx)).build())
            .build()
    }

    fun canPost(ctx: Context) = ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun manager(ctx: Context): NotificationManager = ctx.getSystemService(NotificationManager::class.java)
}
