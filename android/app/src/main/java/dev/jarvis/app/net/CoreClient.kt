package dev.jarvis.app.net

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.PowerManager
import android.util.Log
import dev.jarvis.app.data.Pairing
import dev.jarvis.app.data.SecureStore
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

sealed interface ConnState {
    /** No desktop paired yet. */
    data object Unpaired : ConnState

    /** Paired, but we intentionally hold no socket (persistent connection off and app backgrounded). */
    data class Idle(val desktopName: String) : ConnState

    /** Reaching the PC: the first try, right after a drop, or after a network change / app open. */
    data class Connecting(val desktopName: String, val host: String = "") : ConnState

    /** [lockedTurns]: the PC enforces what a locked phone may ask (WelcomeMsg.lockedTurns, 1.18). */
    class Connected(
        val desktopName: String, val host: String, val coreVersion: String, val lockedTurns: Boolean = false,
        val owner: String = "",
    ) : ConnState

    /**
     * Desktop unreachable; retrying with backoff (quiet retries stay Offline, they don't flip to Connecting).
     * [since] = when it was last connected (or first failed); [needsRepair] = its certificate no longer matches.
     */
    data class Offline(
        val desktopName: String,
        val reason: String,
        val retryAt: Long,
        val since: Long = 0L,
        val needsRepair: Boolean = false,
        /** Something the user can do about it (turn Tailscale on, turn remote access on). */
        val hint: ConnectionPolicy.Hint? = null,
        /** The phone is on the PC's LAN and knows how to wake it: offer "Wake <PC>". */
        val canWake: Boolean = false,
    ) : ConnState

    /** The desktop rejected our token (revoked). Needs re-pairing. */
    data class Rejected(val desktopName: String) : ConnState
}

val ConnState.isConnected: Boolean get() = this is ConnState.Connected

class RpcException(message: String) : Exception(message)
/** The request never left the phone (no socket / send refused): safe to handle it elsewhere. */
class NotConnectedException : Exception("Not connected to your PC")

/** The request was sent but the connection dropped before the answer: the PC may have acted on it. */
class ConnectionLostException : Exception("Lost the connection to your PC")

class PairingException(message: String, val fatal: Boolean = false) : Exception(message)

data class PairResult(val token: String, val desktopName: String, val host: String, val fp: String)

/** Each Connected instance identifies exactly one authenticated socket, even across a quick reconnect. */
interface PcConnection {
    val pairing: StateFlow<Pairing?>
    val owner: String? get() = pairing.value?.owner
    val state: StateFlow<ConnState>
    val connected: ConnState.Connected? get() = (state.value as? ConnState.Connected)?.takeIf { it.owner == owner }
    val welcome: StateFlow<WelcomeMsg?>
    val events: SharedFlow<EventMsg>
    suspend fun rpc(
        method: String, params: JsonObject = JsonObject(emptyMap()), timeoutMs: Long = 20_000,
        session: ConnState.Connected? = connected,
    ): JsonElement?
}

/**
 * Owns the single WebSocket to core (wss://host:7718/ws). Races the paired hosts (staggered starts, see
 * [ConnectionPolicy.raceOrder]; the first to finish TLS + hello wins, the rest are cancelled), pins the
 * certificate by fingerprint, sends `hello` with this phone's tools, reconnects with jittered exponential
 * backoff (minutes while the screen is off) and retries at once on a network change or app open.
 */
class CoreClient(
    context: Context,
    private val store: SecureStore,
    private val deviceInfo: () -> DeviceInfo,
    private val tools: () -> List<ToolSpec>,
) : PcConnection {
    override val pairing = store.pairing
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _state = MutableStateFlow<ConnState>(
        store.pairing.value?.let { ConnState.Idle(it.desktopName) } ?: ConnState.Unpaired,
    )
    override val state: StateFlow<ConnState> = _state.asStateFlow()

    private val _welcome = MutableStateFlow<WelcomeMsg?>(null)
    override val welcome: StateFlow<WelcomeMsg?> = _welcome.asStateFlow()

    private val _events = MutableSharedFlow<EventMsg>(extraBufferCapacity = 512)
    override val events: SharedFlow<EventMsg> = _events.asSharedFlow()

    /** Executes a phone tool on core's request. Returns (ok, result text). */
    @Volatile
    var toolHandler: (suspend (ToolInvokeMsg) -> Pair<Boolean, String>)? = null

    private val wanted = MutableStateFlow(false)
    private val kick = Channel<Unit>(Channel.CONFLATED)
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonElement?>>()
    private val ids = AtomicLong()

    private data class Live(val session: ConnState.Connected, val socket: WebSocket)
    @Volatile private var liveSocket: Live? = null
    private val socket: WebSocket? get() = liveSocket?.socket

    /** Where the live socket goes, for plain HTTPS requests to the same PC (null while not connected). */
    @Volatile
    private var endpoint: Endpoint? = null

    private data class Endpoint(val host: String, val port: Int, val fp: String)

    // No OkHttp pings: their interval is fixed per socket, and one every 15 s all night cost battery. [keepAlive] checks
    // the link only after nothing has come from the PC for a while (15 s screen on, 90 s off); the PC pings too.
    private val baseClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()

    /** When the live socket last brought anything from the PC. */
    @Volatile private var lastRx = 0L

    /** What this phone shows (client.view): the chat on screen, or that it is in the background. */
    private data class View(val conversationId: String?, val background: Boolean, val owner: String? = null)
    private val view = MutableStateFlow(View(null, background = true))

    /** The PC closed with 4403 (remote access off) and hasn't been reached since. */
    @Volatile private var remoteOffSeen = false

    private val _waking = MutableStateFlow(false)
    /** A Wake-on-LAN packet went out and the phone is retrying while the PC wakes. */
    val waking: StateFlow<Boolean> = _waking.asStateFlow()

    private val cm = context.getSystemService(ConnectivityManager::class.java)

    /** Screen on/off: sets how long the loop waits between rounds. */
    private val screenOn = MutableStateFlow(context.getSystemService(PowerManager::class.java)?.isInteractive ?: true)
    private val policyChanged = Channel<Unit>(Channel.CONFLATED)

    /** The physical networks, and the route the live socket was opened on. */
    private val path = NetPath<String>()
    private val routeKick = Channel<Unit>(Channel.CONFLATED)
    @Volatile private var sessionRoute: String? = null
    @Volatile private var sessionOpenedAt = 0L

    /** The network's lasting addresses (IPv6 privacy addresses rotate on their own and aren't a new route). */
    private fun addressesOf(lp: LinkProperties?): Set<String> =
        lp?.linkAddresses?.filter { it.flags and IFA_F_TEMPORARY == 0 }?.mapNotNullTo(HashSet()) { it.address?.hostAddress } ?: emptySet()

    init {
        val screen = object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) {
                screenOn.value = intent.action == Intent.ACTION_SCREEN_ON
                policyChanged.trySend(Unit)
            }
        }
        context.applicationContext.registerReceiver(
            screen,
            IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_SCREEN_OFF)
            },
            Context.RECEIVER_NOT_EXPORTED,
        )
        cm?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            private var current: Network? = null
            override fun onAvailable(network: Network) {
                val changed = current != null && current != network
                current = network
                if (changed) socket?.cancel() // the old socket is bound to a dead route
                reconnectNow()
            }

            override fun onLost(network: Network) {
                if (network == current) {
                    current = null
                    socket?.cancel()
                }
            }
        })
        // The networks underneath. With a VPN (Tailscale) up, the default network above is the VPN and doesn't
        // change when Wi-Fi gives way to mobile data, so without this the app shows Connected for the 15-30 s it
        // takes the dead socket's pings to fail, and sends into it.
        val physical = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        runCatching {
            cm?.registerNetworkCallback(physical, object : ConnectivityManager.NetworkCallback() {
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    val key = network.toString()
                    val link = NetPath.Link(
                        wifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET),
                        cellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                        validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
                        addresses = path.link(key)?.addresses ?: addressesOf(cm?.getLinkProperties(network)),
                    )
                    if (path.up(key, link)) routeKick.trySend(Unit)
                }

                override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                    val key = network.toString()
                    val cur = path.link(key) ?: return
                    if (path.up(key, cur.copy(addresses = addressesOf(lp)))) routeKick.trySend(Unit)
                }

                override fun onLost(network: Network) {
                    if (path.down(network.toString())) routeKick.trySend(Unit)
                }
            })
        }.onFailure { Log.w(TAG, "Can't watch the networks under the VPN", it) }
        scope.launch {
            for (u in routeKick) {
                val changeStarted = System.currentTimeMillis()
                // Let a switch settle (Wi-Fi going, mobile data taking over) before acting, so it acts once.
                while (withTimeoutOrNull(ROUTE_SETTLE_MS) { routeKick.receive() } != null) Unit
                val now = path.route()
                val ws = socket
                if (ws != null && sessionOpenedAt >= changeStarted) {
                    // Opened during the switch (the default-network callback already reconnected): it's on the new route.
                    sessionRoute = now
                } else if (ws != null && NetPath.shouldReconnect(sessionRoute, now)) {
                    Log.i(TAG, "The network under the connection changed; reconnecting")
                    ws.cancel()
                } else if (ws == null && now != null) {
                    reconnectNow()
                }
            }
        }

        scope.launch {
            combine(wanted, store.pairing.distinctKey()) { w, p -> w to p }
                .distinctUntilChanged()
                .collectLatest { (w, key) ->
                    val p = store.pairing.value
                    when {
                        key == null || p == null -> _state.value = ConnState.Unpaired
                        !w -> _state.value = ConnState.Idle(p.desktopName)
                        else -> connectForever()
                    }
                }
        }
    }

    /** Whether a connection should currently be held (foreground UI, service, assistant session). */
    fun setWanted(value: Boolean) {
        wanted.value = value
    }

    /** Skip the current backoff wait and try again now. */
    fun reconnectNow() {
        kick.trySend(Unit)
    }

    fun send(json: String): Boolean = socket?.send(json) ?: false

    /**
     * Tells the PC which chat is on screen ([background]: no Argus screen is up), so it streams this phone only that
     * chat's text. Sent on every change and after every connect.
     */
    fun setView(conversationId: String?, background: Boolean) {
        val next = View(conversationId?.takeIf { it != "local" && !background }, background, owner)
        if (view.value == next) return
        view.value = next
        val session = connected ?: return
        scope.launch { runCatching { rpc(Methods.CLIENT_VIEW, viewParams(), 10_000, session) } }
    }

    private fun viewParams(): JsonObject = view.value.let { v ->
        buildJsonObject {
            put("conversationId", v.conversationId?.takeIf { v.owner == owner })
            put("background", v.background)
        }
    }

    /**
     * Checks the link whenever nothing has come from the PC for [ConnectionPolicy.keepAliveMs]: client.view (any
     * answer counts, even an older PC's "Unknown method"). No answer in time cancels the socket, and the loop reconnects.
     */
    private suspend fun keepAlive(ws: WebSocket) {
        while (socket === ws) {
            val on = screenOn.value
            val every = ConnectionPolicy.keepAliveMs(on)
            val idle = System.currentTimeMillis() - lastRx
            if (idle < every) {
                // Wait out the rest, or re-plan at once when the screen turns on or off.
                withTimeoutOrNull(every - idle) { screenOn.first { it != on } }
                continue
            }
            val alive = try {
                rpc(Methods.CLIENT_VIEW, viewParams(), ConnectionPolicy.probeTimeoutMs(on))
                true
            } catch (e: RpcException) {
                true
            } catch (e: TimeoutCancellationException) {
                false
            } catch (e: Exception) {
                return // the session is ending anyway
            }
            if (!alive && socket === ws) {
                Log.i(TAG, "No answer from the PC; reconnecting")
                ws.cancel()
                return
            }
            lastRx = System.currentTimeMillis()
        }
    }

    /**
     * "Wake <PC>": the magic packet to each of its LAN adapters, then a try every few seconds for a minute and a half
     * while it starts. Returns false when there was nothing to send.
     */
    fun wakePc(): Boolean {
        val p = store.pairing.value ?: return false
        if (p.wake.isEmpty() || _waking.value) return false
        _waking.value = true
        scope.launch {
            try {
                val sent = WakeOnLan.send(p.wake)
                Log.i(TAG, "Wake-on-LAN: $sent packets")
                if (sent == 0) return@launch
                val until = System.currentTimeMillis() + WAKE_RETRY_MS
                while (System.currentTimeMillis() < until && _state.value !is ConnState.Connected) {
                    reconnectNow()
                    withTimeoutOrNull(6_000) { _state.first { it is ConnState.Connected } }
                }
            } finally {
                _waking.value = false
            }
        }
        return true
    }

    override suspend fun rpc(method: String, params: JsonObject, timeoutMs: Long, session: ConnState.Connected?): JsonElement? {
        // Capture socket and identity together. A switch during encoding cannot redirect this frame.
        val live = liveSocket?.takeIf { it.session === session && it.session === connected } ?: throw NotConnectedException()
        val ws = live.socket
        val id = "p" + ids.incrementAndGet()
        val deferred = CompletableDeferred<JsonElement?>()
        pending[id] = deferred
        try {
            val frame = WireJson.encodeToString(RpcMsg.serializer(), RpcMsg(id = id, method = method, params = params))
            if (live !== liveSocket || session !== connected || !ws.send(frame)) throw NotConnectedException()
            return withTimeout(timeoutMs) { deferred.await() }
        } finally {
            pending.remove(id)
        }
    }

    /**
     * Plain HTTPS GET of [path] on the PC the socket is connected to: same host, port and pinned
     * certificate as /ws, no redirects. The caller closes the response.
     * Throws [NotConnectedException] when there is no live connection.
     */
    suspend fun httpGet(path: String): Response = withContext(Dispatchers.IO) {
        val ep = endpoint ?: throw NotConnectedException()
        val url = httpsUrl(ep.host, ep.port, path) ?: throw IOException("Bad path")
        val tm = PinnedTrustManager(ep.fp)
        val client = clientFor(tm).newBuilder()
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
        client.newCall(Request.Builder().url(url).build()).execute()
    }

    // ───────────────────────────── Connection loop ─────────────────────────────

    private suspend fun connectForever() {
        var failures = 0
        var offlineSince: Long? = null
        var lostAt: Long? = null
        // Say "Connecting" for this round: the first one, right after a drop, or after a kick (network change,
        // app open, Reconnect). Quiet retries in between leave the status at Offline.
        var announce = true
        while (true) {
            val p = store.pairing.value ?: return
            if (announce || _state.value !is ConnState.Offline) _state.value = ConnState.Connecting(p.desktopName)
            kick.tryReceive() // this round answers any earlier kick (e.g. an app open while connected)
            when (val r = race(p)) {
                Attempt.Rejected -> {
                    _state.value = ConnState.Rejected(p.desktopName)
                    awaitCancellation()
                }
                is Attempt.Ready -> {
                    failures = 0
                    offlineSince = null
                    if (runSession(p, r) == Outcome.Rejected) {
                        _state.value = ConnState.Rejected(p.desktopName)
                        awaitCancellation()
                    }
                    lostAt = System.currentTimeMillis()
                    announce = true
                    delay(400)
                }
                is Attempt.Failed -> {
                    failures++
                    val now = System.currentTimeMillis()
                    val since = offlineSince ?: (lostAt ?: now).also { offlineSince = it }
                    val wait = ConnectionPolicy.backoff(failures, screenOn.value)
                    if (r.failure == ConnectionPolicy.Failure.REMOTE_OFF) remoteOffSeen = true
                    val net = networkNow(p)
                    val hint = ConnectionPolicy.hint(r.failure, p.hosts, net.offPcNetwork, net.vpnUp, remoteOffSeen)
                    val next = ConnState.Offline(
                        p.desktopName,
                        ConnectionPolicy.describe(r.failure, hint, p.desktopName),
                        now + wait,
                        since = since,
                        needsRepair = r.failure == ConnectionPolicy.Failure.CERT_MISMATCH,
                        hint = hint,
                        canWake = hint == null && net.onPcLan && p.wake.isNotEmpty() && ConnectionPolicy.mayBeAsleep(r.failure),
                    )
                    val cur = _state.value
                    // Only a real change reaches the UI and the notification; a new retry time alone doesn't.
                    if (cur !is ConnState.Offline || cur.copy(retryAt = 0) != next.copy(retryAt = 0)) _state.value = next
                    Log.i(TAG, "Unreachable (${r.detail}); retry #$failures in ${wait / 1000}s")
                    announce = waitForRetry(failures)
                }
            }
        }
    }

    /**
     * Waits out the backoff after [failures] failed rounds. Returns true when kicked (retry now, and say so),
     * false when the wait ran out. Turning the screen on or off re-plans the wait from when it started.
     */
    private suspend fun waitForRetry(failures: Int): Boolean {
        val start = System.currentTimeMillis()
        policyChanged.tryReceive()
        while (true) {
            val remaining = start + ConnectionPolicy.backoff(failures, screenOn.value) - System.currentTimeMillis()
            if (remaining <= 0) return false
            val kicked = withTimeoutOrNull(remaining) {
                select<Boolean> {
                    kick.onReceive { true }
                    policyChanged.onReceive { false }
                }
            } ?: return false
            if (kicked) return true
        }
    }

    private data class NetNow(val offPcNetwork: Boolean, val vpnUp: Boolean, val onPcLan: Boolean)

    /** Where the phone is, for the offline hint and "Wake <PC>". */
    private fun networkNow(p: Pairing): NetNow {
        val c = cm ?: return NetNow(offPcNetwork = false, vpnUp = false, onPcLan = false)
        val vpnUp = runCatching { c.getNetworkCapabilities(c.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }.getOrDefault(false)
        // The phone's own LAN addresses (Wi-Fi or Ethernet underneath any VPN), with their prefix lengths.
        val lan = runCatching {
            @Suppress("DEPRECATION")
            c.allNetworks.filter { n ->
                val caps = c.getNetworkCapabilities(n) ?: return@filter false
                !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                    (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
            }.flatMap { n ->
                c.getLinkProperties(n)?.linkAddresses.orEmpty()
                    .filter { it.address is java.net.Inet4Address }
                    .mapNotNull { la -> la.address.hostAddress?.let { it to la.prefixLength } }
            }
        }.getOrDefault(emptyList())
        val onPcLan = WakeOnLan.onPcLan(lan, p.wake)
        // Off the PC's network: mobile data only, or a Wi-Fi that isn't the PC's (known once it sent its wake details).
        val off = onMobileData() || (lan.isNotEmpty() && p.wake.isNotEmpty() && !onPcLan)
        return NetNow(off, vpnUp, onPcLan)
    }

    private fun onMobileData(): Boolean {
        val caps = runCatching { cm?.getNetworkCapabilities(cm.activeNetwork) }.getOrNull() ?: return false
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
    }

    /**
     * One round: every address of the PC, started [ConnectionPolicy.STAGGER_MS] apart (sooner when an earlier
     * one fails). The first to finish TLS + hello wins and the others are cancelled; a PC that refuses the token
     * ends the round at once.
     */
    private suspend fun race(p: Pairing): Attempt = coroutineScope {
        val hosts = ConnectionPolicy.raceOrder(p.hosts, p.lastHost, onMobileData())
        if (hosts.isEmpty()) return@coroutineScope Attempt.Failed(ConnectionPolicy.Failure.OTHER, "no addresses")
        val results = Channel<Attempt>(Channel.UNLIMITED)
        val failed = Channel<Unit>(Channel.UNLIMITED)
        val starter = launch {
            hosts.forEachIndexed { i, host ->
                if (i > 0) withTimeoutOrNull(ConnectionPolicy.STAGGER_MS) { failed.receive() }
                launch {
                    val r = handshake(p, host)
                    if (r is Attempt.Failed) failed.trySend(Unit)
                    if (!results.trySend(r).isSuccess) (r as? Attempt.Ready)?.dispose()
                }
            }
        }
        var outcome: Attempt? = null
        val failures = mutableListOf<Attempt.Failed>()
        while (outcome == null && failures.size < hosts.size) {
            when (val r = results.receive()) {
                is Attempt.Failed -> failures += r
                else -> outcome = r
            }
        }
        starter.cancelAndJoin()
        results.close()
        // A loser that finished at the same moment as the winner: close it.
        for (extra in results) if (extra !== outcome) (extra as? Attempt.Ready)?.dispose()
        outcome ?: run {
            val worst = ConnectionPolicy.worst(failures.map { it.failure }) ?: ConnectionPolicy.Failure.OTHER
            Attempt.Failed(worst, failures.joinToString("; ") { it.detail })
        }
    }

    private sealed interface Outcome {
        data object Ended : Outcome
        data object Rejected : Outcome
    }

    private sealed interface Attempt {
        class Ready(val host: String, val ws: WebSocket, val inbox: Channel<WsEvent>, val welcome: WelcomeMsg) : Attempt {
            fun dispose() {
                ws.cancel()
                inbox.close()
            }
        }
        data object Rejected : Attempt
        data class Failed(val failure: ConnectionPolicy.Failure, val detail: String) : Attempt
    }

    private sealed interface WsEvent {
        data object Open : WsEvent
        data class Text(val text: String) : WsEvent
        data class Closed(val code: Int, val reason: String) : WsEvent
        data class Failure(val error: Throwable) : WsEvent
    }

    private fun listenerFor(inbox: Channel<WsEvent>) = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            inbox.trySend(WsEvent.Open)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            inbox.trySend(WsEvent.Text(text))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            inbox.trySend(WsEvent.Closed(code, reason))
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            inbox.trySend(WsEvent.Closed(code, reason))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            inbox.trySend(WsEvent.Failure(t))
        }
    }

    private fun clientFor(tm: PinnedTrustManager) = baseClient.newBuilder()
        .sslSocketFactory(tm.socketFactory(), tm)
        .hostnameVerifier(PinnedHostnameVerifier)
        .build()

    /** Opens [host], sends hello and waits for welcome. On anything but Ready the socket is closed. */
    private suspend fun handshake(p: Pairing, host: String): Attempt {
        val tm = PinnedTrustManager(p.fp)
        val inbox = Channel<WsEvent>(Channel.UNLIMITED)
        val ws = clientFor(tm).newWebSocket(Request.Builder().url(wsUrl(host, p.port)).build(), listenerFor(inbox))
        var handedOver = false
        try {
            when (val first = withTimeoutOrNull(7_000) { inbox.receive() }) {
                null -> return Attempt.Failed(ConnectionPolicy.Failure.TIMEOUT, "$host: timed out")
                is WsEvent.Open -> Unit
                is WsEvent.Failure -> return Attempt.Failed(classify(first.error), "$host: ${describe(first.error)}")
                is WsEvent.Closed -> return when (first.code) {
                    CloseCodes.UNAUTHORIZED -> Attempt.Rejected
                    CloseCodes.REMOTE_OFF -> Attempt.Failed(ConnectionPolicy.Failure.REMOTE_OFF, "$host: remote access is off")
                    else -> Attempt.Failed(ConnectionPolicy.Failure.OTHER, "$host: closed by PC")
                }
                is WsEvent.Text -> Unit
            }
            val hello = HelloMsg(device = deviceInfo(), token = p.token, tools = tools())
            ws.send(WireJson.encodeToString(HelloMsg.serializer(), hello))

            val welcome = withTimeoutOrNull(10_000) {
                while (true) {
                    when (val ev = inbox.receive()) {
                        is WsEvent.Text -> {
                            val obj = runCatching { WireJson.parseToJsonElement(ev.text).jsonObject }.getOrNull() ?: continue
                            if (obj.type() == "welcome") return@withTimeoutOrNull WireJson.decodeFromJsonElement(WelcomeMsg.serializer(), obj)
                        }
                        is WsEvent.Closed -> return@withTimeoutOrNull when (ev.code) {
                            CloseCodes.UNAUTHORIZED -> REJECTED
                            CloseCodes.REMOTE_OFF -> REMOTE_OFF
                            else -> null
                        }
                        is WsEvent.Failure -> return@withTimeoutOrNull null
                        WsEvent.Open -> Unit
                    }
                }
                @Suppress("UNREACHABLE_CODE")
                null
            }
            if (welcome === REJECTED) return Attempt.Rejected
            if (welcome === REMOTE_OFF) return Attempt.Failed(ConnectionPolicy.Failure.REMOTE_OFF, "$host: remote access is off")
            if (welcome == null) return Attempt.Failed(ConnectionPolicy.Failure.TIMEOUT, "$host: no welcome")
            handedOver = true
            return Attempt.Ready(host, ws, inbox, welcome)
        } finally {
            if (!handedOver) {
                ws.cancel()
                inbox.close()
            }
        }
    }

    /** The won connection, until it closes. */
    private suspend fun runSession(p: Pairing, ready: Attempt.Ready): Outcome {
        val ws = ready.ws
        val welcome = ready.welcome
        var live: kotlinx.coroutines.Job? = null
        try {
            if (p.owner != owner) return Outcome.Ended
            val session = ConnState.Connected(welcome.desktopName.ifBlank { p.desktopName }, ready.host, welcome.coreVersion, welcome.lockedTurns, p.owner)
            liveSocket = Live(session, ws)
            sessionRoute = path.route()
            sessionOpenedAt = System.currentTimeMillis()
            endpoint = Endpoint(ready.host, p.port, p.fp)
            _state.value = session
            _welcome.value = welcome.copy(session = session)
            remoteOffSeen = false
            lastRx = System.currentTimeMillis()
            store.updateFromWelcome(p.owner, welcome, ready.host)
            // What this phone shows, so the PC streams it only that chat's text.
            scope.launch { runCatching { rpc(Methods.CLIENT_VIEW, viewParams(), 10_000, session) } }
            live = scope.launch { keepAlive(ws) }

            for (ev in ready.inbox) {
                when (ev) {
                    is WsEvent.Text -> {
                        lastRx = System.currentTimeMillis()
                        handleFrame(ev.text, session)
                    }
                    is WsEvent.Closed -> return if (ev.code == CloseCodes.UNAUTHORIZED) Outcome.Rejected else Outcome.Ended
                    is WsEvent.Failure -> {
                        Log.i(TAG, "Socket dropped: ${ev.error.message}")
                        return Outcome.Ended
                    }
                    WsEvent.Open -> Unit
                }
            }
            return Outcome.Ended
        } finally {
            live?.cancel()
            if (socket === ws) {
                liveSocket = null
                _welcome.value = null
                endpoint = null
                sessionRoute = null
            }
            ready.dispose()
            // Not Connected any more, before the waiting requests fail: a request that failed here must not see
            // Connected and be sent again, and new ones wait for the reconnect instead of going nowhere.
            if (_state.value is ConnState.Connected) _state.value = ConnState.Connecting(p.desktopName)
            val err = ConnectionLostException()
            pending.values.forEach { it.completeExceptionally(err) }
            pending.clear()
        }
    }

    private fun handleFrame(text: String, session: ConnState.Connected) {
        val obj = runCatching { WireJson.parseToJsonElement(text).jsonObject }.getOrElse {
            Log.w(TAG, "Bad frame: ${text.take(120)}")
            return
        }
        when (obj.type()) {
            "rpc.result" -> {
                val r = runCatching { WireJson.decodeFromJsonElement(RpcResultMsg.serializer(), obj) }.getOrNull() ?: return
                val d = pending[r.id] ?: return
                if (r.ok) d.complete(r.result) else d.completeExceptionally(RpcException(r.error ?: "Request failed"))
            }
            "ev" -> runCatching { WireJson.decodeFromJsonElement(EventMsg.serializer(), obj) }
                .onSuccess { _events.tryEmit(it.copy(session = session)) }
            "tool.invoke" -> {
                val inv = runCatching { WireJson.decodeFromJsonElement(ToolInvokeMsg.serializer(), obj) }.getOrNull() ?: return
                scope.launch {
                    val handler = toolHandler
                    val (ok, result) = if (handler == null) {
                        false to "The phone isn't ready to run tools yet."
                    } else {
                        val limit = ToolTimeouts.forInvoke(inv.name, inv.args)
                        runCatching { withTimeoutOrNull(limit) { handler(inv) } ?: (false to ToolTimeouts.timedOut(inv.name, limit)) }
                            .getOrElse { false to "Phone tool failed: ${it.message ?: it.javaClass.simpleName}" }
                    }
                    send(WireJson.encodeToString(ToolResultMsg.serializer(), ToolResultMsg(callId = inv.callId, ok = ok, result = result)))
                }
            }
            "welcome" -> runCatching { WireJson.decodeFromJsonElement(WelcomeMsg.serializer(), obj) }
                .onSuccess { _welcome.value = it.copy(session = session) }
        }
    }

    // ───────────────────────────── Pairing ─────────────────────────────

    /**
     * Exchanges a one-time pairing [code] for a long-lived token. Tries [hosts] in order.
     * With [fp] null (manual entry) the code is NEVER sent to an unverified certificate: the
     * PC's certificate is fetched first and [verifyFp] must confirm it (the user compares it
     * with the one shown next to the code on the PC); pairing then runs pinned to it.
     */
    suspend fun pair(
        hosts: List<String>,
        port: Int,
        fp: String?,
        code: String,
        onTrying: (String) -> Unit = {},
        verifyFp: suspend (String) -> Boolean = { false },
    ): PairResult {
        var lastError = "Couldn't reach your PC"
        val given = fp?.takeIf { it.isNotBlank() }?.let(PinnedTrustManager::normalizeFp)
        for (host in sortHosts(hosts)) {
            onTrying(host)
            val pin = given ?: run {
                val seen = probeFingerprint(host, port)
                if (seen == null) {
                    lastError = "Couldn't reach $host"
                    null
                } else if (!verifyFp(seen)) {
                    throw PairingException("Pairing cancelled — the PC's certificate wasn't confirmed.", fatal = true)
                } else seen
            } ?: continue
            val tm = PinnedTrustManager(pin)
            val inbox = Channel<WsEvent>(Channel.UNLIMITED)
            val ws = clientFor(tm).newWebSocket(Request.Builder().url(wsUrl(host, port)).build(), listenerFor(inbox))
            try {
                when (val first = withTimeoutOrNull(7_000) { inbox.receive() }) {
                    null -> {
                        lastError = "Timed out reaching $host"
                        continue
                    }
                    is WsEvent.Failure -> {
                        lastError = describe(first.error)
                        continue
                    }
                    is WsEvent.Closed -> {
                        lastError = "Your PC closed the connection"
                        continue
                    }
                    else -> Unit
                }
                ws.send(WireJson.encodeToString(PairMsg.serializer(), PairMsg(device = deviceInfo(), code = code.trim())))
                val result = withTimeoutOrNull(12_000) {
                    while (true) {
                        when (val ev = inbox.receive()) {
                            is WsEvent.Text -> {
                                val obj = runCatching { WireJson.parseToJsonElement(ev.text).jsonObject }.getOrNull() ?: continue
                                when (obj.type()) {
                                    "paired" -> {
                                        val paired = WireJson.decodeFromJsonElement(PairedMsg.serializer(), obj)
                                        return@withTimeoutOrNull PairResult(
                                            token = paired.token,
                                            desktopName = paired.desktopName,
                                            host = host,
                                            fp = pin,
                                        )
                                    }
                                    "rpc.result" -> {
                                        val err = obj["error"]?.jsonPrimitive?.content
                                        if (err != null) throw PairingException(err, fatal = true)
                                    }
                                }
                            }
                            is WsEvent.Closed -> throw PairingException(
                                if (ev.code == CloseCodes.UNAUTHORIZED || ev.code in 4000..4999) {
                                    ev.reason.ifBlank { "That pairing code wasn't accepted. Create a new one on your PC." }
                                } else {
                                    "Your PC closed the connection"
                                },
                                fatal = ev.code in 4000..4999,
                            )
                            is WsEvent.Failure -> throw PairingException(describe(ev.error))
                            WsEvent.Open -> Unit
                        }
                    }
                    @Suppress("UNREACHABLE_CODE")
                    null
                }
                if (result != null) {
                    if (result.fp.isBlank()) throw PairingException("Couldn't read the PC's certificate", fatal = true)
                    return result
                }
                lastError = "Your PC didn't answer the pairing request"
            } catch (e: PairingException) {
                if (e.fatal) throw e
                lastError = e.message ?: lastError
            } finally {
                ws.cancel()
                inbox.close()
            }
        }
        throw PairingException(lastError)
    }

    /** TLS-handshake [host] without trusting it, to read its certificate fingerprint (nothing is sent). */
    private suspend fun probeFingerprint(host: String, port: Int): String? = withContext(Dispatchers.IO) {
        val tm = PinnedTrustManager(null)
        val h = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
        runCatching {
            clientFor(tm).newCall(Request.Builder().url("https://$h:$port/health").build()).execute().close()
        }
        tm.observedFp
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    private fun describe(t: Throwable): String = when {
        t is SSLException && t.causeChain().any { it is CertificateException } ->
            "Certificate didn't match your PC — re-pair to fix"
        t is UnknownHostException -> "Host not found"
        t is ConnectException -> "PC not reachable"
        t is SocketTimeoutException -> "Timed out"
        t is IOException -> t.message ?: "Network error"
        else -> t.message ?: t.javaClass.simpleName
    }

    private fun classify(t: Throwable): ConnectionPolicy.Failure = when {
        t is SSLException && t.causeChain().any { it is CertificateException } -> ConnectionPolicy.Failure.CERT_MISMATCH
        t is UnknownHostException -> ConnectionPolicy.Failure.HOST_NOT_FOUND
        t is ConnectException || t is NoRouteToHostException -> ConnectionPolicy.Failure.UNREACHABLE
        t is SocketTimeoutException -> ConnectionPolicy.Failure.TIMEOUT
        else -> ConnectionPolicy.Failure.OTHER
    }

    private fun Throwable.causeChain(): Sequence<Throwable> = generateSequence(this) { it.cause }

    private fun JsonObject.type(): String? = runCatching { this["t"]?.jsonPrimitive?.content }.getOrNull()

    /** Identity of a pairing, ignoring bookkeeping such as lastHost/desktopName/hosts. */
    private fun StateFlow<Pairing?>.distinctKey() = map { p ->
        // Not the hosts: the PC's welcome updates them, and that must not drop the live connection (each round reads them).
        p?.let { "${it.token}|${it.fp}|${it.port}" }
    }.distinctUntilChanged()

    companion object {
        private const val TAG = "CoreClient"
        /** How long the networks must stay unchanged before the route counts as settled. */
        private const val ROUTE_SETTLE_MS = 1_500L
        /** linux/if_addr.h: an IPv6 privacy (temporary) address. */
        private const val IFA_F_TEMPORARY = 0x01
        private val REJECTED = WelcomeMsg(desktopName = "\u0000rejected")
        private val REMOTE_OFF = WelcomeMsg(desktopName = "\u0000remote-off")
        /** How long "Wake <PC>" keeps trying to reach it. */
        private const val WAKE_RETRY_MS = 90_000L

        fun wsUrl(host: String, port: Int): String {
            val h = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
            return "wss://$h:$port/ws"
        }

        /**
         * https://host:port + [path] for a path on the PC itself ("/update/3f9c…"). Null unless [path]
         * is a plain absolute path, so a path can never point the request at another host.
         */
        fun httpsUrl(host: String, port: Int, path: String): String? {
            if (!path.startsWith("/") || path.startsWith("//")) return null
            if (path.any { it.isWhitespace() || it == '\\' || it == '@' || it == '#' || it.code < 0x20 }) return null
            val h = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
            return "https://$h:$port$path"
        }

        /** Tailscale CGNAT (100.64.0.0/10) first, then private LAN IPs, then everything else; stable otherwise. */
        fun sortHosts(hosts: List<String>): List<String> = hosts
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
            .withIndex()
            .sortedWith(compareBy({ hostRank(it.value) }, { it.index }))
            .map { it.value }

        internal fun hostRank(h: String): Int {
            val parts = h.split('.').mapNotNull { it.toIntOrNull() }
            if (parts.size == 4) {
                if (parts[0] == 100 && parts[1] in 64..127) return 0
                if (parts[0] == 10 || (parts[0] == 192 && parts[1] == 168) || (parts[0] == 172 && parts[1] in 16..31)) return 1
                if (parts[0] == 127) return 3
                return 2
            }
            return if (h.endsWith(".ts.net")) 0 else 2
        }
    }
}
