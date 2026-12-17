package dev.jarvis.app

import android.app.Application
import android.content.Context
import android.os.Build
import android.provider.Settings
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import dev.jarvis.app.assistant.Assistant
import dev.jarvis.app.assistant.ChatStore
import dev.jarvis.app.assistant.Outbox
import dev.jarvis.app.data.AppPrefs
import dev.jarvis.app.data.SecureStore
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.DeviceInfo
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.NotifyEvent
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.net.ParkingSpot
import dev.jarvis.app.offline.OfflineAssistant
import dev.jarvis.app.places.Parking
import dev.jarvis.app.places.Places
import dev.jarvis.app.reminders.Backups
import dev.jarvis.app.service.ConnectionService
import dev.jarvis.app.service.Notifications
import dev.jarvis.app.service.PhoneNotices
import dev.jarvis.app.tools.AppVisibility
import dev.jarvis.app.tools.PhoneTools
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.Scenes
import dev.jarvis.app.update.AppUpdater
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull

/** Process-wide singletons. Small enough not to need a DI framework. */
class Graph(app: Application) {
    val prefs = AppPrefs(app)
    val secure = SecureStore(app)
    val tools = PhoneTools(app)
    val client = CoreClient(
        context = app,
        store = secure,
        deviceInfo = {
            DeviceInfo(
                id = prefs.deviceId,
                name = Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() }
                    ?: "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}",
                kind = "android",
                appVersion = BuildConfig.VERSION_NAME,
            )
        },
        tools = { tools.specs },
    )
    /** Chats; the list and the last ones opened are also kept on the phone (noBackupFilesDir) for reading offline. */
    val store = ChatStore(client, dev.jarvis.app.assistant.ChatCache(app.noBackupFilesDir) { client.owner })
    /** Lists, saved on the phone and usable with the PC out of reach. */
    val lists = dev.jarvis.app.lists.ListsStore(app, client)
    /** Calendar, saved on the phone for a window around today; changes made offline sync when the PC is back. */
    val calendar = dev.jarvis.app.calendar.CalendarStore(app, client)
    val offline = OfflineAssistant(app, tools, lists, calendar)
    /** Messages the user chose to send when the PC is back. */
    val outbox = Outbox(app.filesDir, owner = { client.owner })
    val assistant = Assistant(app, client, store, prefs, offline, outbox)
    /** Reply and approval notifications. */
    val notices = PhoneNotices(app, this, CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate))
    val updater = AppUpdater(app, client, prefs, BuildConfig.VERSION_NAME)
    /** For work a notification button starts (it outlives the receiver's call). */
    val pcScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    /** The PC's screen being used by Argus, and its always-on listening (1.15). */
    val pc = dev.jarvis.app.pc.PcActivity(app, client, pcScope)

    /** The guide (user manual), with the last copy kept on the phone (noBackupFilesDir) for reading offline. */
    val guide = dev.jarvis.app.guide.GuideStore(
        client,
        dev.jarvis.app.guide.GuideCache(app.noBackupFilesDir) { secure.pairing.value?.fp },
        CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
    )

    /** Short-lived reasons to hold the PC connection (e.g. a notification's Snooze button). */
    val connectionHolds = MutableStateFlow(0)

    /** Keeps the socket wanted until the returned function is called. */
    fun holdConnection(): () -> Unit {
        connectionHolds.update { it + 1 }
        var released = false
        return {
            if (!released) {
                released = true
                connectionHolds.update { it - 1 }
            }
        }
    }
}

val Context.graph: Graph get() = (applicationContext as JarvisApp).graph

class JarvisApp : Application() {
    lateinit var graph: Graph
        private set

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val foreground = MutableStateFlow(false)

    override fun onCreate() {
        super.onCreate()
        graph = Graph(this)
        // Streams a crashed run muted for always-on listening's tones go back first (BeepMute).
        dev.jarvis.app.voice.BeepMute.restoreLeftovers(this)
        Notifications.createChannels(this)
        // Reminder backup: set its alarm again (a force stop or reboot clears alarms) and keep it in step with the PC.
        Backups.init(this)
        // Place reminders: put the geofences back (a reboot or force stop clears them).
        Places.init(this)
        graph.store.onCoreTimers = { list ->
            Backups.onCorePending(this, list)
            Places.onCorePending(this, list)
        }
        // Event automations' place fences: watched with the reminders', never shown; tied to the pairing they came on.
        graph.store.onCoreAutomationPlaces = { list, session -> Places.onCoreAutomations(this, list, session.owner) }
        graph.store.onCoreLists = graph.lists::onServer
        graph.store.onCoreCalendar = { alerts -> graph.calendar.onCoreUpdated(alerts) }
        J.applyPalette(Scenes.compose(graph.prefs.prefs.value.scene, graph.prefs.prefs.value.orb))

        graph.client.toolHandler = { inv ->
            val out = graph.tools.execute(inv.name, inv.args)
            out.ok to out.text
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(
            LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_START -> {
                        AppVisibility.foreground = true
                        foreground.value = true
                        graph.assistant.onScreen.value = true
                        ConnectionService.sync(this)
                        ConnectionService.upgrade(this)
                        graph.client.reconnectNow()
                        graph.updater.onForeground()
                    }
                    Lifecycle.Event.ON_STOP -> {
                        AppVisibility.foreground = false
                        foreground.value = false
                        // Always-on listening is only ever on while Argus is on screen (also off when the phone locks).
                        graph.assistant.onScreen.value = false
                    }
                    else -> Unit
                }
            },
        )

        // Hold a socket while visible, while the service runs, while the overlay is up, or while a reply to
        // something asked on this phone is still coming. When everything goes away, linger a minute so in-flight
        // replies/tool calls finish.
        var release: Job? = null
        scope.launch {
            combine(
                foreground, ConnectionService.running, graph.assistant.overlayActive, graph.connectionHolds, graph.assistant.turnsInFlight,
            ) { fg, svc, ov, holds, turns ->
                fg || svc || ov || holds > 0 || turns
            }
                .distinctUntilChanged()
                .collect { want ->
                    release?.cancel()
                    if (want) {
                        graph.client.setWanted(true)
                    } else {
                        release = scope.launch {
                            delay(60_000)
                            graph.client.setWanted(false)
                        }
                    }
                }
        }

        // The home-screen widget shows the next event: redraw it when the calendar cache changes (debounced).
        scope.launch {
            graph.calendar.events.collectLatest {
                delay(1_000)
                dev.jarvis.app.widget.HomeWidget.changed(this@JarvisApp)
            }
        }

        // Tell the PC which chat is on screen (or none, in the background): it streams this phone only that chat's text.
        scope.launch {
            combine(foreground, graph.store.currentId) { fg, id -> fg to id }.distinctUntilChanged().collect { (fg, id) ->
                graph.client.setView(id, background = !fg)
            }
        }

        // The notice engine: keep the PC's notice settings for filtering, and send what waited for a connection.
        scope.launch { graph.store.settings.collect { s -> s?.notices?.let { dev.jarvis.app.tools.NoticeForwarder.rememberSettings(this@JarvisApp, it) } } }
        scope.launch {
            graph.client.state.map { it.isConnected }.distinctUntilChanged().collect { up ->
                if (up) dev.jarvis.app.tools.NoticeForwarder.onConnected(this@JarvisApp)
            }
        }

        // Remember the PC's theme so the next cold start opens in it (JarvisTheme animates changes).
        scope.launch {
            graph.store.settings.collect { s ->
                val name = s?.persona?.name?.trim()?.ifBlank { null }
                if (name != null && name != graph.prefs.prefs.value.assistantName) graph.prefs.update { it.copy(assistantName = name) }
                val a = s?.appearance ?: return@collect
                val p = graph.prefs.prefs.value
                if (a.scene != p.scene || a.orb != p.orb) graph.prefs.update { it.copy(scene = a.scene, orb = a.orb) }
            }
        }

        // Keep the service in step with pairing changes.
        scope.launch {
            graph.secure.pairing.collect {
                ConnectionService.sync(this@JarvisApp)
                // Another PC's (or no PC's) automation fences stop here, and their reports are never sent.
                Places.onOwner(this@JarvisApp, graph.client.owner)
            }
        }

        // Core-pushed notifications (reminders, timers, …) become Android notifications, unless this phone's
        // backup alarm already showed that reminder while the PC was out of reach.
        scope.launch {
            graph.client.events.collect { ev ->
                if (ev.ev == Events.NOTIFY) {
                    ev.data?.let { runCatching { WireJson.decodeFromJsonElement(NotifyEvent.serializer(), it) }.getOrNull() }
                        ?.let { if (Backups.onCoreNotify(this@JarvisApp, it)) Notifications.postNotify(this@JarvisApp, it) }
                } else if (ev.ev == Events.PARKING_UPDATED) {
                    val spot = ev.data?.takeIf { it !is JsonNull }?.let { runCatching { WireJson.decodeFromJsonElement(ParkingSpot.serializer(), it) }.getOrNull() }
                    Parking.onCore(this@JarvisApp, spot)
                }
            }
        }

        // Quiet hours apply to the phone's own reminder notices too.
        scope.launch {
            graph.store.settings.collect { s -> if (s != null) Backups.onQuietHours(this@JarvisApp, s.announce?.quietHours) }
        }

        // Back in reach: tell the PC what the phone showed while it was away, hand over offline snoozes, and send
        // what the user held for it.
        scope.launch {
            graph.client.state.map { it.isConnected }.distinctUntilChanged().collect { connected ->
                if (connected) {
                    launch(Dispatchers.IO) { runCatching { Backups.sync(this@JarvisApp, graph) } }
                    launch(Dispatchers.IO) { runCatching { Places.sync(this@JarvisApp) } }
                    launch(Dispatchers.IO) { runCatching { Parking.sync(this@JarvisApp) } }
                    // Alarms and timers the offline assistant set or cancelled: onto the PC's calendar.
                    launch(Dispatchers.IO) { runCatching { dev.jarvis.app.alarms.PhoneAlarms.sync(this@JarvisApp) } }
                    graph.assistant.flushOutbox()
                }
            }
        }

        // Replies and approvals that land while no Argus screen is up.
        graph.notices.start(foreground)
        // Argus using the PC's screen: an ongoing notification with Stop while it runs.
        graph.pc.start()
    }
}
