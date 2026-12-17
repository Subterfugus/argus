package dev.jarvis.app.ui.home

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.widthIn
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import kotlinx.coroutines.delay
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.ModelChoice
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConnectionPolicy
import dev.jarvis.app.net.Tailscale
import dev.jarvis.app.places.Parking
import dev.jarvis.app.ui.chat.Exchange
import dev.jarvis.app.ui.chat.InputBar
import dev.jarvis.app.ui.chat.rememberComposerFiles
import dev.jarvis.app.ui.chat.QueuedMessages
import dev.jarvis.app.ui.chat.latestExchange
import dev.jarvis.app.ui.chat.phaseCaption
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.fadeEdges
import dev.jarvis.app.ui.components.ModelPickerSheet
import dev.jarvis.app.ui.components.OrbCore
import dev.jarvis.app.ui.components.orbHaze
import dev.jarvis.app.ui.components.rememberOrbDriver
import dev.jarvis.app.ui.components.tapOrHold
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.unit.sp
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.StatusPill
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.sceneBackdrop
import java.time.LocalTime
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first

@Composable
fun rememberMicAction(onGranted: () -> Unit): () -> Unit {
    val g = LocalContext.current.graph
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) onGranted()
    }
    return {
        if (g.assistant.hasMicPermission() || g.assistant.phase.value != Phase.IDLE) onGranted()
        else launcher.launch(Manifest.permission.RECORD_AUDIO)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HomeScreen(
    onConversations: () -> Unit,
    onSettings: () -> Unit,
    onLists: () -> Unit,
    onCalendar: () -> Unit,
    onPair: (manual: Boolean) -> Unit,
    onOpenConversation: (String) -> Unit,
    autoListen: Boolean,
    onAutoListenConsumed: () -> Unit,
) {
    val context = LocalContext.current
    val g = context.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val waking by g.client.waking.collectAsStateWithLifecycle()
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    val attach = androidx.compose.runtime.key(pairing?.owner) { rememberComposerFiles() }
    val update by g.updater.card.collectAsStateWithLifecycle()
    val phase by g.assistant.phase.collectAsStateWithLifecycle()
    val level by g.assistant.level.collectAsStateWithLifecycle()
    val partial by g.assistant.partial.collectAsStateWithLifecycle()
    val threads by g.store.threads.collectAsStateWithLifecycle()
    val currentId by g.store.currentId.collectAsStateWithLifecycle()
    val settings by g.store.settings.collectAsStateWithLifecycle()
    val prefs by g.prefs.prefs.collectAsStateWithLifecycle()
    val providers by g.store.providers.collectAsStateWithLifecycle()
    val timers by g.store.timers.collectAsStateWithLifecycle()
    val conversations by g.store.conversations.collectAsStateWithLifecycle()
    val confirms by g.store.confirms.collectAsStateWithLifecycle()
    val localConfirm by g.assistant.localConfirm.collectAsStateWithLifecycle()
    val pending by g.assistant.pending.collectAsStateWithLifecycle()
    val parkingRequest by Parking.request.collectAsStateWithLifecycle()
    var parkingSheet by rememberSaveable { mutableStateOf<Boolean?>(null) } // null = closed, true = save on open
    LaunchedEffect(parkingRequest) {
        val r = parkingRequest ?: return@LaunchedEffect
        Parking.request.value = null
        parkingSheet = r == "save"
    }
    parkingSheet?.let { save -> ParkingSheet(saveNow = save, onDismiss = { parkingSheet = null }) }
    val waiting = pending.lastOrNull()
    val scope = rememberCoroutineScope()

    val nextModel = ModelChoice.next(conversations.firstOrNull { it.id == currentId }, settings, prefs.provider, prefs.model)
    val messages = currentId?.let { threads[it] }.orEmpty()

    val (user, replies) = remember(messages) { latestExchange(messages) }
    val hasExchange = user != null || replies.isNotEmpty() || waiting != null || phase == Phase.LISTENING || phase == Phase.THINKING
    val online = conn is ConnState.Connected

    // Next up, handoff from the PC.
    val now = rememberNow(null)
    val next = remember(timers, now) { NextUp.pick(timers, now) }
    var dismissedHandoff by rememberSaveable { mutableStateOf<String?>(null) }
    val candidate = remember(conversations, now, dismissedHandoff) {
        Handoff.candidate(conversations, now)?.takeIf { it.id != dismissedHandoff }
    }
    LaunchedEffect(candidate?.id, online) {
        val c = candidate ?: return@LaunchedEffect
        if (online && g.store.needsLoad(c.id)) g.store.loadThread(c.id)
    }
    val handoff = candidate?.takeIf { Handoff.fromPc(threads[it.id].orEmpty()) }

    val micAction = rememberMicAction { g.assistant.orbTapped() }
    // Holding the sphere switches always-on listening (only while the app is on screen; off when it leaves).
    val alwaysOn by g.assistant.alwaysOn.collectAsStateWithLifecycle()
    val holdAction = rememberMicAction { g.assistant.toggleAlwaysOn() }
    val hold = dev.jarvis.app.ui.components.rememberHoldState()
    LaunchedEffect(autoListen) {
        if (autoListen) {
            onAutoListenConsumed()
            if (g.assistant.phase.value == Phase.IDLE) micAction()
        }
    }

    var input by rememberSaveable(pairing?.owner) { mutableStateOf("") }
    var picker by remember { mutableStateOf(false) }
    val config = LocalConfiguration.current
    // The core (orb + dial) as large as the width allows, like the desktop's Home; it steps back for a reply.
    // It also leaves room for the greeting and actions below it (taller with large fonts, or the keyboard
    // up), so the hero never pushes them out of view.
    val density = LocalDensity.current
    var viewport by remember { mutableStateOf(0.dp) }
    val belowCore = 215.dp * density.fontScale.coerceAtLeast(1f)
    val fullCore = (config.screenWidthDp.dp - 16.dp)
        .let { if (viewport > 0.dp) minOf(it, viewport - belowCore) else it }
        .coerceIn(200.dp, 380.dp)
    val orbSize by animateDpAsState(
        when {
            hasExchange -> 176.dp
            conn == ConnState.Unpaired || conn is ConnState.Rejected -> fullCore * 0.82f
            else -> fullCore
        },
        J.slow(),
        label = "orb",
    )
    val warm = confirms.isNotEmpty() || localConfirm != null
    val driver = rememberOrbDriver(phase, level, dimmed = !online && phase == Phase.IDLE, warm = warm)

    // Home is the sphere in a dark void (desktop .shell--home .main): the scene's void, the orb's light.
    Box(Modifier.fillMaxSize().background(J.void).orbHaze(J.accent, centerY = 0.32f).sceneBackdrop()) {
        Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()) {
            Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 8.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                // The pill takes what the icons leave (a long PC name at a large font size shortens, the icons keep
                // their size).
                Box(Modifier.weight(1f)) {
                    StatusPill(conn, onClick = {
                        when (conn) {
                            ConnState.Unpaired, is ConnState.Rejected -> onPair(false)
                            is ConnState.Offline -> if ((conn as ConnState.Offline).needsRepair) onPair(false) else g.client.reconnectNow()
                            else -> onSettings()
                        }
                    })
                }
                if (hasExchange) IconBtn(JIcons.Plus, "New conversation", { g.assistant.newConversation() })
                IconBtn(JIcons.Calendar, "Calendar", onCalendar)
                IconBtn(JIcons.ListChecks, "Lists", onLists)
                IconBtn(JIcons.Chats, "Conversations", onConversations)
                IconBtn(JIcons.Settings, "Settings", onSettings)
            }

            val orb: @Composable (Dp) -> Unit = { size ->
                OrbCore(
                    driver,
                    Modifier
                        .size(size)
                        .clip(androidx.compose.foundation.shape.CircleShape)
                        .tapOrHold(
                            hold,
                            tapLabel = "Talk",
                            holdLabel = if (alwaysOn) "Stop always listening" else "Keep listening",
                            onTap = micAction,
                            onHeld = holdAction,
                        )
                        .semantics { contentDescription = "Argus orb. ${phaseCaption(phase, online, waiting != null, alwaysOn)}" },
                    warm = warm,
                    alwaysOn = alwaysOn,
                    hold = { hold.value },
                )
                // Words only when something is happening; at rest a quiet hint.
                Text(
                    phaseCaption(phase, online, waiting != null, alwaysOn),
                    style = JType.small.copy(color = if (phase == Phase.IDLE) J.textQuiet else J.textDim),
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(top = 2.dp).semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            val content: @Composable () -> Unit = {
                AnimatedContent(
                    targetState = when {
                        hasExchange -> "exchange"
                        conn == ConnState.Unpaired -> "unpaired"
                        conn is ConnState.Rejected -> "rejected"
                        else -> "empty"
                    },
                    transitionSpec = { fadeIn(J.slow()) togetherWith fadeOut(J.fast()) },
                    label = "home",
                ) { mode ->
                    when (mode) {
                        "exchange" -> Column(Modifier.fillMaxWidth()) {
                            Exchange(user, replies, phase, partial, Modifier.padding(bottom = 24.dp), waiting = waiting)
                            QueuedMessages(currentId, Modifier.padding(bottom = 24.dp))
                        }
                        "unpaired" -> Welcome(
                            title = "Connect your PC",
                            body = "Pair with Argus on your PC for the full assistant. Timers, alarms, calls and the flashlight already work.",
                            primary = "Scan pairing code" to { onPair(false) },
                            secondary = "Enter code manually" to { onPair(true) },
                        )
                        "rejected" -> Welcome(
                            title = "Pairing expired",
                            body = "Your PC no longer recognises this phone. Make a new pairing code on your PC under Devices.",
                            primary = "Pair again" to { onPair(false) },
                            secondary = null,
                        )
                        else -> Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                            HomeStatus(conn, waking)
                            AnimatedVisibility(next != null, enter = fadeIn(J.slow()), exit = fadeOut(J.fast())) {
                                next?.let { t ->
                                    NextUpLine(
                                        t,
                                        onSnooze = {
                                            scope.launch {
                                                runCatching { g.store.snoozeTimer(dev.jarvis.app.reminders.SnoozeRequest.create(t.id, 10)) }
                                                    .onSuccess { g.assistant.notice("Snoozed for 10 minutes.") }
                                                    .onFailure { g.assistant.notice("Couldn't snooze. Is your PC connected?") }
                                            }
                                        },
                                        onSkip = {
                                            scope.launch {
                                                runCatching { g.store.skipTimer(t.id) }
                                                    .onSuccess { g.assistant.notice("Skipped. It's back next time.") }
                                                    .onFailure {
                                                        val old = it.message.orEmpty().contains("Unknown method")
                                                        g.assistant.notice(if (old) "Update Argus on your PC to skip one time." else "Couldn't skip. Is your PC connected?")
                                                    }
                                            }
                                        },
                                        onCancel = {
                                            scope.launch {
                                                runCatching { g.store.cancelTimer(t.id) }
                                                    .onFailure { g.assistant.notice("Couldn't cancel. Is your PC connected?") }
                                            }
                                        },
                                        onPause = {
                                            scope.launch {
                                                runCatching { g.store.pauseTimer(t.id) }
                                                    .onSuccess { g.assistant.notice("Paused. Resume it on your PC in Settings → Calls for me.") }
                                                    .onFailure { g.assistant.notice("Couldn't pause. Is your PC connected?") }
                                            }
                                        },
                                        modifier = Modifier.padding(top = 4.dp),
                                    )
                                }
                            }
                            PlaceLines(
                                timers,
                                onCancel = { t ->
                                    scope.launch {
                                        runCatching { g.store.cancelTimer(t.id) }
                                            .onFailure { g.assistant.notice("Couldn't cancel. Is your PC connected?") }
                                    }
                                },
                                modifier = Modifier.padding(top = if (next != null) 2.dp else 14.dp),
                            )
                            HomeActions(
                                handoff = handoff,
                                onContinue = onOpenConversation,
                                onDismissHandoff = { dismissedHandoff = handoff?.id },
                                showBrief = online,
                                onBrief = { g.assistant.briefMe() },
                                onParking = { save -> parkingSheet = save },
                                modifier = Modifier.padding(top = 16.dp),
                            )
                        }
                    }
                }
            }

            val updateCard: @Composable (Modifier) -> Unit = { m ->
                UpdateCardSlot(update, onUpdate = { g.updater.start(context) }, onNotNow = { g.updater.dismiss() }, modifier = m.fillMaxWidth())
            }

            val landscape = config.screenWidthDp > config.screenHeightDp && config.screenHeightDp < 560
            if (landscape) {
                // Short, wide window: orb on the left, conversation on the right.
                Row(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(0.38f), horizontalAlignment = Alignment.CenterHorizontally) {
                        orb(if (hasExchange) 150.dp else 220.dp)
                    }
                    Column(
                        Modifier.weight(0.62f).fillMaxHeight().verticalScroll(rememberScrollState()).padding(start = 16.dp, top = 8.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        updateCard(Modifier.padding(bottom = 12.dp))
                        content()
                    }
                }
            } else {
                // With the keyboard up the column is short and the exchange starts below the fold: keep the latest ask
                // at the top of what's left and its reply under it, until the user scrolls by hand.
                val homeScroll = rememberScrollState()
                var exchangeTop by remember { mutableIntStateOf(0) }
                val imeUp = WindowInsets.isImeVisible
                LaunchedEffect(hasExchange, user?.id, imeUp) {
                    if (!hasExchange || !imeUp) return@LaunchedEffect
                    val margin = with(density) { 8.dp.roundToPx() }
                    coroutineScope {
                        val follow = launch {
                            snapshotFlow { minOf(homeScroll.maxValue, (exchangeTop - margin).coerceAtLeast(0)) }
                                .collect { target -> if (homeScroll.value != target) homeScroll.scrollTo(target) }
                        }
                        homeScroll.interactionSource.interactions.first { it is DragInteraction.Start }
                        follow.cancel()
                    }
                }
                Column(
                    Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .onSizeChanged { viewport = with(density) { it.height.toDp() } }
                        .fadeEdges(top = homeScroll.value > 0, bottom = homeScroll.canScrollForward)
                        .verticalScroll(homeScroll)
                        .padding(horizontal = 24.dp)
                        .widthIn(max = 640.dp)
                        .align(Alignment.CenterHorizontally),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    updateCard(Modifier.padding(top = 8.dp))
                    Spacer(Modifier.height(if (hasExchange) 0.dp else 8.dp))
                    orb(orbSize)
                    Spacer(Modifier.height(if (hasExchange) 18.dp else 22.dp))
                    Box(Modifier.onPlaced { exchangeTop = it.positionInParent().y.toInt() }) { content() }
                }
            }

            Column(Modifier.widthIn(max = 720.dp).align(Alignment.CenterHorizontally).padding(horizontal = 16.dp).padding(bottom = 12.dp)) {
                AnimatedVisibility(online, enter = fadeIn(J.med()), exit = fadeOut(J.fast())) {
                    // The model that answers the next message here (the chat on screen, else a new chat).
                    val label = ModelChoice.label(providers, nextModel.provider, nextModel.model)
                    Row(
                        Modifier
                            .padding(bottom = 4.dp)
                            .clip(J.r6)
                            .pressable({ picker = true })
                            .semantics { contentDescription = "Model: $label. Change" }
                            .heightIn(min = 48.dp)
                            .padding(horizontal = 4.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(label, style = JType.caption.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Spacer(Modifier.width(4.dp))
                        Icon(JIcons.ChevronDown, null, tint = J.textQuiet, modifier = Modifier.size(14.dp))
                    }
                }
                InputBar(
                    text = input,
                    onText = { input = it },
                    onSend = {
                        val t = input
                        input = ""
                        scope.launch { attach.send(context, t) }
                    },
                    phase = phase,
                    onMic = micAction,
                    placeholder = if (online) "Ask Argus…" else "Set a timer, call someone…",
                    attach = attach,
                )
            }
        }
        if (picker) {
            ModelPickerSheet(
                providers = providers,
                selectedProvider = if (nextModel.followsDefault) null else nextModel.provider,
                selectedModel = if (nextModel.followsDefault) null else nextModel.model,
                defaultLabel = ModelChoice.label(providers, settings?.provider, settings?.model.orEmpty()),
                onSelect = { p, m ->
                    g.assistant.pickModel(p, m)
                    picker = false
                },
                onDismiss = { picker = false },
            )
        }
    }
}

/**
 * Under the orb when nothing is happening: nothing while connected (the orb's own caption says what to do); while
 * the PC is out of reach, why, and the one thing to do about it as a real button.
 */
@Composable
private fun HomeStatus(conn: ConnState, waking: Boolean) {
    val context = LocalContext.current
    val line = when (conn) {
        is ConnState.Offline -> offlineLine(conn, waking)
        is ConnState.Connecting -> "Reaching ${conn.desktopName}…"
        else -> null
    } ?: return
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
        Text(
            line,
            style = JType.small,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
        )
        val action: Pair<String, () -> Unit>? = (conn as? ConnState.Offline)?.let { off ->
            when {
                off.hint == ConnectionPolicy.Hint.TAILSCALE_OFF && Tailscale.installed(context) -> "Open Tailscale" to { Tailscale.open(context) }
                off.canWake && !waking -> "Wake ${off.desktopName}" to { context.graph.client.wakePc(); Unit }
                else -> null
            }
        }
        if (action != null) {
            Spacer(Modifier.height(14.dp))
            SecondaryButton(action.first, action.second)
        }
    }
}

/** What Home says while the PC is out of reach: the reason when the user can do something about it. */
private fun offlineLine(conn: ConnState.Offline, waking: Boolean): String {
    val pc = conn.desktopName
    val still = "Phone actions still work."
    return when {
        conn.needsRepair -> "${pc}'s certificate changed, so this phone won't connect until you pair it again. $still"
        waking -> "Waking $pc. This can take a minute."
        conn.hint == ConnectionPolicy.Hint.TAILSCALE_OFF -> "Tailscale is off on this phone, so $pc can't be reached away from home. $still"
        conn.hint == ConnectionPolicy.Hint.NO_TAILSCALE_ADDRESS -> "This pairing has no Tailscale address, so $pc can only be reached on its own network. $still"
        conn.hint == ConnectionPolicy.Hint.REMOTE_OFF -> "Remote access is off on $pc. Turn it on in Argus's settings there. $still"
        conn.canWake -> "$pc isn't answering. It may be asleep. $still"
        else -> "$pc is unreachable. I can still handle timers, alarms, calls, texts and other phone actions."
    }
}

@Composable
private fun Welcome(title: String, body: String, primary: Pair<String, () -> Unit>, secondary: Pair<String, () -> Unit>?) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
        Text(title, style = JType.display, textAlign = TextAlign.Center)
        Spacer(Modifier.height(10.dp))
        Text(body, style = JType.small, textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = 8.dp))
        Spacer(Modifier.height(24.dp))
        Column(verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            PrimaryButton(primary.first, primary.second, Modifier.fillMaxWidth(), icon = JIcons.Scan)
            secondary?.let { SecondaryButton(it.first, it.second, Modifier.fillMaxWidth()) }
        }
    }
}
