package dev.jarvis.app

import androidx.compose.ui.draw.shadow
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import dev.jarvis.app.assist.ReplyFollow
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import dev.jarvis.app.ui.components.fadeEdges
import dev.jarvis.app.ui.components.glass
import androidx.compose.foundation.layout.requiredSize
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.ui.JarvisChrome
import dev.jarvis.app.ui.chat.Exchange
import dev.jarvis.app.ui.chat.InputBar
import dev.jarvis.app.ui.chat.latestExchange
import dev.jarvis.app.ui.chat.phaseCaption
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.Orb
import dev.jarvis.app.ui.components.connColor
import dev.jarvis.app.ui.components.connLabel
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.home.rememberMicAction
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.JarvisTheme

/**
 * Compact assistant overlay: opened by the side key / corner swipe (VoiceInteractionSession),
 * ACTION_ASSIST, ACTION_VOICE_COMMAND, the Quick Settings tile and the app shortcut.
 * Starts listening immediately.
 */
class AssistActivity : ComponentActivity() {
    private var listenRequest by mutableStateOf(0)
    /** Bumped when a shortcut asks something straight away (Lights on / off): the sheet then closes by itself. */
    private var sayRequest by mutableStateOf(0)
    /** The keyguard is up: the sheet is over the lock screen (only with Settings → Voice → Use on the lock screen). */
    private var locked by mutableStateOf(false)
    /** Waiting for the owner to unlock (the PIN / fingerprint prompt is up). */
    private var unlocking by mutableStateOf(false)
    private val afterUnlock = mutableListOf<() -> Unit>()

    private val gate = object : dev.jarvis.app.assistant.Assistant.LockGate {
        override fun locked(): Boolean = refreshLocked()
        override fun unlockThen(then: () -> Unit) = requestUnlock(then)
    }

    private val userPresent = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: android.content.Context, intent: Intent) {
            refreshLocked()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.SHOW_WHEN_LOCKED) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            // Over the lock screen the side key / tile opens straight to listening; LockedAsk decides what may be
            // sent before the phone is unlocked.
            setShowWhenLocked(graph.prefs.prefs.value.lockScreenAsk)
        }
        refreshLocked()
        registerReceiver(userPresent, android.content.IntentFilter(Intent.ACTION_USER_PRESENT))
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        val a = graph.assistant
        // Over the lock screen nothing from before is shown: a fresh chat every time.
        if (locked || System.currentTimeMillis() - a.lastActivityAt > 3 * 60_000) a.newConversation()
        if (savedInstanceState == null) handle(intent)
        setContent {
            val prefs by graph.prefs.prefs.collectAsStateWithLifecycle()
            JarvisTheme(scene = prefs.scene, orb = prefs.orb) {
                AssistOverlay(
                    listenRequest, sayRequest, locked, unlocking,
                    onDismiss = ::finish, onOpenApp = { graph.assistant.whenUnlocked(::openApp) },
                )
            }
        }
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(userPresent) }
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        refreshLocked()
    }

    /** Reads the keyguard now (it can go away under the sheet: fingerprint, Smart Lock). */
    private fun refreshLocked(): Boolean {
        val now = getSystemService(android.app.KeyguardManager::class.java)?.isKeyguardLocked == true
        if (locked != now) locked = now
        if (!now && afterUnlock.isNotEmpty()) runAfterUnlock()
        return now
    }

    private fun requestUnlock(then: () -> Unit) {
        if (!refreshLocked()) return then()
        afterUnlock += then
        if (unlocking) return
        unlocking = true
        val km = getSystemService(android.app.KeyguardManager::class.java)
        km.requestDismissKeyguard(this, object : android.app.KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() {
                unlocking = false
                locked = false
                runAfterUnlock()
            }

            override fun onDismissCancelled() = gaveUp()
            override fun onDismissError() = gaveUp()
        })
    }

    private fun gaveUp() {
        unlocking = false
        if (afterUnlock.isEmpty()) return
        afterUnlock.clear()
        graph.assistant.notice("Still locked, so nothing was sent.")
    }

    private fun runAfterUnlock() {
        unlocking = false
        val todo = afterUnlock.toList()
        afterUnlock.clear()
        todo.forEach { it() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onStart() {
        super.onStart()
        graph.assistant.overlayActive.value = true
        graph.assistant.lockGate = gate
        graph.client.reconnectNow()
    }

    override fun onStop() {
        super.onStop()
        graph.assistant.overlayActive.value = false
        if (graph.assistant.lockGate === gate) graph.assistant.lockGate = null
        graph.assistant.cancelListening()
        // An overlay shouldn't linger behind whatever the user (or an action) switched to; but the unlock prompt
        // may cover it, and what was asked is sent once it's done.
        if (!isChangingConfigurations && !unlocking) finish()
    }

    private fun handle(intent: Intent?) {
        when (intent?.action) {
            ACTION_SAY -> {
                val text = QUICK_SAY[intent.getStringExtra(EXTRA_SAY)] ?: return
                intent.removeExtra(EXTRA_SAY)
                sayRequest++
                graph.assistant.submit(text, voice = false)
            }
            ACTION_LISTEN, Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND, null, Intent.ACTION_MAIN -> listenRequest++
        }
    }

    private fun openApp() {
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }

    companion object {
        const val ACTION_LISTEN = "dev.jarvis.app.action.LISTEN"
        /** A launcher shortcut that asks one fixed thing ([EXTRA_SAY] names which; nothing else is accepted, since any
         *  app can start this activity). */
        const val ACTION_SAY = "dev.jarvis.app.action.SAY"
        const val EXTRA_SAY = "say"
        val QUICK_SAY = mapOf(
            "lights_on" to "Turn the lights on",
            "lights_off" to "Turn the lights off",
        )
    }
}

@Composable
private fun AssistOverlay(
    listenRequest: Int,
    sayRequest: Int,
    locked: Boolean,
    unlocking: Boolean,
    onDismiss: () -> Unit,
    onOpenApp: () -> Unit,
) {
    val g = LocalContext.current.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val phase by g.assistant.phase.collectAsStateWithLifecycle()
    val alwaysOn by g.assistant.alwaysOn.collectAsStateWithLifecycle()
    val level by g.assistant.level.collectAsStateWithLifecycle()
    val partial by g.assistant.partial.collectAsStateWithLifecycle()
    val threads by g.store.threads.collectAsStateWithLifecycle()
    val currentId by g.store.currentId.collectAsStateWithLifecycle()
    val messages = currentId?.let { threads[it] }.orEmpty()
    val (user, replies) = remember(messages) { latestExchange(messages) }
    val online = conn is ConnState.Connected
    val pending by g.assistant.pending.collectAsStateWithLifecycle()
    val waiting = pending.lastOrNull()
    var input by rememberSaveable { mutableStateOf("") }

    val mic = rememberMicAction { g.assistant.orbTapped() }
    val listen = rememberMicAction { if (g.assistant.phase.value == Phase.IDLE || g.assistant.phase.value == Phase.SPEAKING) g.assistant.startListening() }
    LaunchedEffect(listenRequest) { if (listenRequest > 0) listen() }

    // Out of the way after a quick action (QuickClose): asked once, answered briefly, closes a moment later.
    var asked by remember { mutableStateOf(false) }
    var spoken by remember { mutableStateOf(false) }
    var touched by remember { mutableStateOf(false) }
    LaunchedEffect(sayRequest) { if (sayRequest > 0) asked = true }
    // Typing means they're using the sheet: it stays until they close it.
    LaunchedEffect(input.isNotEmpty()) { if (input.isNotEmpty()) touched = true }
    LaunchedEffect(phase) {
        when (phase) {
            Phase.LISTENING -> spoken = false
            Phase.THINKING -> asked = true
            Phase.SPEAKING -> { asked = true; spoken = true }
            Phase.IDLE -> Unit
        }
    }
    val confirms by g.store.confirms.collectAsStateWithLifecycle()
    val localConfirm by g.assistant.localConfirm.collectAsStateWithLifecycle()
    val holdOffers by g.assistant.holdOffers.collectAsStateWithLifecycle()
    val last = replies.lastOrNull()
    val closeIn = dev.jarvis.app.assist.QuickClose.delayMs(
        dev.jarvis.app.assist.QuickClose.Snapshot(
            quickEntry = true,
            asked = asked,
            touched = touched,
            phase = phase,
            alwaysOn = alwaysOn,
            waiting = waiting != null || confirms.isNotEmpty() || localConfirm != null || unlocking,
            replyText = last?.text,
            replyError = !last?.error.isNullOrBlank(),
            replyHasVisual = last?.toolCalls?.any { it.visual != null } == true,
            replyOffersHold = last != null && holdOffers.containsKey(last.id),
            spoken = spoken,
        ),
    )
    LaunchedEffect(closeIn, last?.id) {
        val ms = closeIn ?: return@LaunchedEffect
        kotlinx.coroutines.delay(ms)
        onDismiss()
    }

    val shown = remember { MutableTransitionState(false).apply { targetState = true } }

    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .fillMaxSize()
                .background(J.bg.copy(alpha = 0.5f))
                .clickable(remember { MutableInteractionSource() }, null) {
                    g.assistant.cancelListening()
                    onDismiss()
                },
        )
        AnimatedVisibility(
            shown,
            enter = slideInVertically(tween(320, easing = J.ease)) { it / 3 } + fadeIn(tween(240, easing = J.ease)),
            modifier = Modifier.align(Alignment.BottomCenter),
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(10.dp)
                    .shadow(8.dp, J.r6)
                    .glass(J.r6, J.elevated)
                    .clickable(remember { MutableInteractionSource() }, null) {}
                    .padding(start = 18.dp, end = 10.dp, top = 14.dp, bottom = 16.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier.size(72.dp).clickable(remember { MutableInteractionSource() }, null, role = androidx.compose.ui.semantics.Role.Button) { mic() }
                            .semantics { contentDescription = "Argus orb. ${phaseCaption(phase, online, waiting != null, alwaysOn)}" },
                        contentAlignment = Alignment.Center,
                    ) {
                        // The sphere fills ~54% of its canvas and the rest is glow, so the canvas overflows the 72 dp
                        // target (as the desktop bubble's does) and the sphere itself reads at ~54 dp.
                        Orb(phase, level, Modifier.requiredSize(100.dp), dimmed = !online && phase == Phase.IDLE)
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(phaseCaption(phase, online, waiting != null, alwaysOn), style = JType.label.copy(fontSize = 14.sp, color = if (phase == Phase.IDLE) J.textQuiet else J.text))
                        Spacer(Modifier.height(4.dp))
                        Text(
                            if (locked) "Locked · lights, alarms and reminders only" else connLabel(conn),
                            style = JType.caption.copy(color = if (locked || conn is ConnState.Connected) J.textQuiet else J.warm),
                        )
                    }
                    IconBtn(JIcons.Chats, "Open Argus", onOpenApp)
                    IconBtn(JIcons.Close, "Close", onDismiss)
                }
                val hasContent = user != null || replies.isNotEmpty() || waiting != null || phase == Phase.LISTENING || phase == Phase.THINKING
                if (hasContent) {
                    val scroll = rememberScrollState()
                    // A widget (weather, a stock) comes above the reply's words: keep the words in view as they arrive,
                    // with as much of the widget as fits, until they scroll by hand. Typing doesn't stop it (a typed
                    // ask is when the words sat out of view); a drag does, until the next ask.
                    var dragged by remember(user?.id) { mutableStateOf(false) }
                    LaunchedEffect(scroll) {
                        scroll.interactionSource.interactions.collect {
                            if (it is DragInteraction.Start) { dragged = true; touched = true }
                        }
                    }
                    var viewport by remember { mutableIntStateOf(0) }
                    var content by remember { mutableStateOf<LayoutCoordinates?>(null) }
                    // The words' top and bottom in the scrolled content (so scrolling doesn't move them); reset per reply.
                    var words by remember(last?.id) { mutableStateOf<IntRange?>(null) }
                    val margin = with(LocalDensity.current) { 8.dp.roundToPx() }
                    LaunchedEffect(last?.id, dragged) {
                        if (dragged || last == null) return@LaunchedEffect
                        snapshotFlow {
                            val w = words ?: return@snapshotFlow null
                            ReplyFollow.target(w.first, w.last, viewport, scroll.maxValue, margin)
                        }.collect { target -> if (target != null && scroll.value != target) scroll.scrollTo(target) }
                    }
                    // Fades where there's more to scroll to, so a reply that runs past the sheet (a widget, then its words) looks unfinished.
                    Box(
                        Modifier.fillMaxWidth().heightIn(max = 360.dp)
                            .onSizeChanged { viewport = it.height }
                            .fadeEdges(top = scroll.value > 0, bottom = scroll.canScrollForward)
                            .verticalScroll(scroll)
                            // The scrolled content, its top padding included.
                            .onGloballyPositioned { content = it }
                            .padding(top = 14.dp, end = 8.dp),
                    ) {
                        Exchange(
                            user, replies, phase, partial, waiting = waiting,
                            replyTextModifier = Modifier.onGloballyPositioned { c ->
                                val box = content?.takeIf { it.isAttached } ?: return@onGloballyPositioned
                                val top = box.localPositionOf(c, Offset.Zero).y.toInt()
                                val range = top..(top + c.size.height)
                                if (words != range) words = range
                            },
                        )
                    }
                }
                Spacer(Modifier.height(16.dp))
                InputBar(
                    text = input,
                    onText = { input = it },
                    onSend = {
                        val t = input
                        input = ""
                        g.assistant.submit(t, voice = false)
                    },
                    phase = phase,
                    onMic = mic,
                    micSize = 52.dp,
                    modifier = Modifier.padding(end = 8.dp),
                )
            }
        }
        JarvisChrome()
    }
}
