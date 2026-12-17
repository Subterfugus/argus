package dev.jarvis.app.ui.chat

import dev.jarvis.app.ui.components.fadeEdges
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.text.format.DateUtils
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import dev.jarvis.app.ui.components.glass
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.OfflineRouting
import dev.jarvis.app.assistant.ModelChoice
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.graph
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.ProviderInfo
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.DangerButton
import dev.jarvis.app.ui.components.JMenu
import dev.jarvis.app.ui.components.JMenuItem
import dev.jarvis.app.ui.components.Orb
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.home.rememberMicAction
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.sceneBackdrop
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import dev.jarvis.app.assistant.SearchText
import dev.jarvis.app.net.ConversationSearchHit

/** A compact bar: back, a one-line title (a conversation's name), trailing actions. */
@Composable
fun TopBar(title: String, onBack: () -> Unit, subtitle: String? = null, trailing: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        IconBtn(JIcons.Back, "Back", onBack, tint = J.text)
        Column(Modifier.weight(1f).padding(start = 4.dp).semantics(mergeDescendants = true) { heading() }) {
            Text(title, style = JType.title.copy(fontSize = 19.sp, lineHeight = 24.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
            subtitle?.let { Text(it, style = JType.caption, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        trailing()
    }
}

/** The left edge every screen shares: titles, section headings, rows and empty states start here. */
val PageEdge = 20.dp

/**
 * A screen's head (desktop .view-title): back and the screen's one action on top, then the serif title.
 * Nothing decorates it.
 */
@Composable
fun PageHead(title: String, onBack: () -> Unit, trailing: @Composable () -> Unit = {}) {
    Column(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 4.dp, end = PageEdge), verticalAlignment = Alignment.CenterVertically) {
            IconBtn(JIcons.Back, "Back", onBack, tint = J.text)
            Spacer(Modifier.weight(1f))
            trailing()
        }
        Text(
            title,
            style = JType.page,
            modifier = Modifier.padding(start = PageEdge, end = PageEdge, top = 2.dp, bottom = 16.dp).semantics { heading() },
        )
    }
}

/** A back page: the scene's void and its light; content divided by hairlines. */
@Composable
fun Page(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Box(Modifier.fillMaxSize().background(J.bg).sceneBackdrop()) {
        Column(modifier.fillMaxSize().statusBarsPadding(), content = content)
    }
}

/** What a screen is for, in a sentence, when it has nothing to show yet. Left-aligned on the page's edge. */
@Composable
fun EmptyState(title: String, body: String, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    Column(modifier.fillMaxWidth().padding(horizontal = PageEdge, vertical = 32.dp)) {
        Text(title, style = JType.section)
        Spacer(Modifier.height(6.dp))
        Text(body, style = JType.small)
        if (action != null) {
            Spacer(Modifier.height(16.dp))
            action()
        }
    }
}

/** Open chats first, then the collapsible "Settled" group (like the desktop). */
fun splitSettled(list: List<ConversationSummary>): Pair<List<ConversationSummary>, List<ConversationSummary>> =
    list.partition { !it.settled }

@Composable
fun ConversationsScreen(
    onBack: () -> Unit,
    onOpen: (String) -> Unit,
    onNew: () -> Unit,
    onOpenMessage: (conversationId: String, messageId: String?) -> Unit = { id, _ -> onOpen(id) },
) {
    val g = LocalContext.current.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val list by g.store.conversations.collectAsStateWithLifecycle()
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    val loaded by g.store.conversationsLoaded.collectAsStateWithLifecycle()
    val more by g.store.moreConversations.collectAsStateWithLifecycle()
    val cachedAt by g.store.cachedAt.collectAsStateWithLifecycle()
    val providers by g.store.providers.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var editing by remember { mutableStateOf<ConversationSummary?>(null) }
    var showSettled by rememberSaveable { mutableStateOf(false) }
    val (open, settled) = remember(list) { splitSettled(list) }
    val online = conn is ConnState.Connected

    LaunchedEffect(online) { if (online) g.store.refreshConversations() }

    // Search (PC 1.7+; hidden for an older PC and while it's out of reach).
    val searchSupported by g.store.searchSupported.collectAsStateWithLifecycle()
    val canSearch = online && searchSupported == true
    var query by rememberSaveable(pairing?.owner) { mutableStateOf("") }
    var hits by remember(pairing?.owner) { mutableStateOf<List<ConversationSearchHit>?>(null) }
    var searching by remember { mutableStateOf(false) }
    var searchFailed by remember { mutableStateOf(false) }
    val q = SearchText.normalize(query)?.takeIf { canSearch }
    LaunchedEffect(q, pairing?.owner) {
        searchFailed = false
        if (q == null) {
            hits = null
            searching = false
            return@LaunchedEffect
        }
        searching = true
        delay(SearchText.DEBOUNCE_MS)
        try {
            hits = g.store.search(q)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            searchFailed = true
        }
        searching = false
    }

    fun settle(c: ConversationSummary, settle: Boolean) {
        scope.launch {
            runCatching { g.store.settle(c.id, settle) }
                .onFailure { g.assistant.notice(if (settle) "Couldn't settle that chat." else "Couldn't reopen that chat.") }
        }
    }

    val listScroll = rememberLazyListState()
    Page {
        PageHead("Conversations", onBack) { PrimaryButton("New chat", onNew, icon = JIcons.Plus) }
        if (canSearch) SearchField(query, { query = it }, Modifier.padding(start = PageEdge, end = PageEdge, bottom = 8.dp))
        when {
            q != null -> SearchResults(hits, searching, searchFailed) { h -> onOpenMessage(h.conversation.id, h.messageId) }
            !online && list.isEmpty() -> EmptyState(
                "Your PC is out of reach",
                "Conversations live on your PC. They'll appear here once Argus reconnects.",
            )
            !loaded && list.isEmpty() -> Box(Modifier.fillMaxWidth().padding(top = 80.dp), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(Modifier.size(22.dp), color = J.accent, strokeWidth = 1.6.dp)
            }
            list.isEmpty() -> EmptyState("No conversations yet", "Your chats with Argus, here and on your PC, are kept here.") {
                PrimaryButton("New chat", onNew, icon = JIcons.Plus)
            }
            else -> LazyColumn(state = listScroll, contentPadding = PaddingValues(bottom = 32.dp), modifier = Modifier.fadeEdges(top = listScroll.canScrollBackward).navigationBarsPadding()) {
                // Out of reach: these are the copy saved on this phone (read only until the PC is back). A list loaded
                // before the PC dropped is as it was then, so it says so too.
                val savedAt = cachedAt ?: (conn as? ConnState.Offline)?.since?.takeIf { it > 0 }
                if (!online && savedAt != null) {
                    item(key = "cached") { SavedCopyLine(savedAt, Modifier.padding(horizontal = PageEdge, vertical = 6.dp)) }
                }
                if (open.isEmpty()) {
                    item(key = "all-settled") {
                        Text(
                            "Every chat is settled.",
                            style = JType.small,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = PageEdge, vertical = 18.dp).animateItem(),
                        )
                    }
                }
                items(open, key = { it.id }) { c ->
                    ConversationRow(c, online, providers, Modifier.animateItem(), onOpen = { onOpen(c.id) }, onLong = { if (online) editing = c }, onSettle = { settle(c, true) })
                }
                if (more && online) {
                    // Composed only when scrolled into view: loads the next page of older chats.
                    item(key = "more") {
                        LaunchedEffect(list.size) { g.store.loadMoreConversations() }
                        Box(Modifier.fillMaxWidth().padding(vertical = 14.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(16.dp), color = J.accent, strokeWidth = 1.4.dp)
                        }
                    }
                }
                if (settled.isNotEmpty()) {
                    item(key = "settled-head") {
                        val turn by animateFloatAsState(if (showSettled) 90f else 0f, J.med(), label = "chev")
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(top = 16.dp)
                                .pressable({ showSettled = !showSettled })
                                .heightIn(min = 48.dp)
                                .padding(horizontal = PageEdge, vertical = 12.dp)
                                .animateItem(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("Settled", style = JType.label.copy(color = J.textDim))
                            Spacer(Modifier.width(8.dp))
                            Text(settled.size.toString(), style = JType.label)
                            Spacer(Modifier.width(6.dp))
                            Icon(JIcons.ChevronRight, if (showSettled) "Hide" else "Show", tint = J.textQuiet, modifier = Modifier.size(15.dp).rotate(turn))
                        }
                    }
                    if (showSettled) {
                        items(settled, key = { it.id }) { c ->
                            ConversationRow(c, online, providers, Modifier.animateItem(), onOpen = { onOpen(c.id) }, onLong = { if (online) editing = c }, onSettle = { settle(c, false) })
                        }
                    }
                }
            }
        }
    }

    editing?.let { c ->
        var title by remember(c.id) { mutableStateOf(c.title) }
        val rename = {
            scope.launch { runCatching { g.store.rename(c.id, title.trim()) } }
            editing = null
        }
        AlertDialog(
            onDismissRequest = { editing = null },
            containerColor = J.elevated,
            shape = J.r6,
            title = { Text("Conversation", style = JType.title) },
            modifier = Modifier.border(1.dp, J.hairlineStrong, J.r6),
            text = {
                OutlinedTextField(
                    title, { title = it }, singleLine = true, textStyle = JType.body,
                    // Done on the keyboard renames, as the button does.
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(capitalization = androidx.compose.ui.text.input.KeyboardCapitalization.Sentences, imeAction = androidx.compose.ui.text.input.ImeAction.Done),
                    keyboardActions = androidx.compose.foundation.text.KeyboardActions(onDone = { rename() }),
                    shape = J.r6,
                    colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = J.accent, unfocusedBorderColor = J.lineControl, cursorColor = J.accent),
                )
            },
            confirmButton = {
                PrimaryButton("Rename", { rename() })
            },
            dismissButton = {
                DangerButton("Delete", {
                    scope.launch { runCatching { g.store.delete(c.id) } }
                    editing = null
                })
            },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ConversationRow(
    c: ConversationSummary,
    online: Boolean,
    providers: List<ProviderInfo>,
    modifier: Modifier,
    onOpen: () -> Unit,
    onLong: () -> Unit,
    onSettle: () -> Unit,
) {
    Column(modifier.fillMaxWidth()) {
    Row(
        Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onOpen, onLongClick = onLong)
            .padding(start = PageEdge, top = 4.dp, bottom = 4.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    c.title.ifBlank { "Untitled" },
                    style = JType.body.copy(color = if (c.settled) J.textDim else J.text),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(12.dp))
                Text(relative(c.updatedAt), style = JType.caption)
            }
            Spacer(Modifier.height(2.dp))
            val meta = listOfNotNull(
                c.model.takeIf { it.isNotBlank() }?.let { ModelChoice.label(providers, c.provider, it) },
                if (c.messageCount == 1) "1 message" else "${c.messageCount} messages",
            ).joinToString(" · ")
            Text(meta, style = JType.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (online) {
            IconBtn(
                if (c.settled) JIcons.Reopen else JIcons.Archive,
                if (c.settled) "Reopen" else "Settle",
                onSettle,
                tint = J.textQuiet,
                iconSize = 18.dp,
            )
        } else {
            Spacer(Modifier.width(12.dp))
        }
    }
    Box(Modifier.padding(start = PageEdge).fillMaxWidth().height(1.dp).background(J.hairline))
    }
}

/** "Saved on this phone at 9:12": what's shown is the copy kept here while the PC is out of reach. */
@Composable
fun SavedCopyLine(savedAt: Long, modifier: Modifier = Modifier) {
    val is24h = android.text.format.DateFormat.is24HourFormat(LocalContext.current)
    Text(
        "Saved on this phone, ${dev.jarvis.app.net.ConnStatus.clock(savedAt, System.currentTimeMillis(), is24h)}. Updates when your PC is back.",
        style = JType.caption,
        modifier = modifier,
    )
}

fun relative(ts: Long, now: Long = System.currentTimeMillis()): String {
    if (ts <= 0) return ""
    // DateUtils says "0 min. ago" for the last minute.
    if (now - ts in 0 until 60_000) return "Just now"
    return DateUtils.getRelativeTimeSpanString(ts, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE).toString()
}

fun copyText(ctx: Context, text: String) {
    ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("Argus", text))
}

@Composable
fun ThreadScreen(id: String, onBack: () -> Unit, focusMessageId: String? = null) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    val openedFor = rememberSaveable(id) { g.client.owner.orEmpty() }
    if (openedFor != pairing?.owner.orEmpty()) {
        LaunchedEffect(id) { onBack() }
        return
    }
    val threads by g.store.threads.collectAsStateWithLifecycle()
    val list by g.store.conversations.collectAsStateWithLifecycle()
    val phase by g.assistant.phase.collectAsStateWithLifecycle()
    val level by g.assistant.level.collectAsStateWithLifecycle()
    val partial by g.assistant.partial.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val pendingAll by g.assistant.pending.collectAsStateWithLifecycle()
    val cachedThreads by g.store.cachedThreads.collectAsStateWithLifecycle()
    val providers by g.store.providers.collectAsStateWithLifecycle()
    val attach = rememberComposerFiles()
    val threadScope = rememberCoroutineScope()
    val cachedAt by g.store.cachedAt.collectAsStateWithLifecycle()
    val pending = pendingAll.filter { it.conversationId == id }
    val summary = list.firstOrNull { it.id == id }
    val messages = threads[id].orEmpty().filter { it.role == "user" || it.role == "assistant" }
    var loading by remember { mutableStateOf(threads[id] == null) }
    var input by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()
    val online = conn is ConnState.Connected

    LaunchedEffect(id, online) {
        g.store.setCurrent(id)
        if (online) g.store.loadThread(id)
        loading = false
    }
    // Opened from a search result: show that message (briefly lit) instead of the end of the chat, until
    // something new arrives.
    var focusDone by rememberSaveable(id, focusMessageId) { mutableStateOf(focusMessageId == null) }
    var holdAt by remember { mutableStateOf(-1) }
    var lit by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(messages.size, loading, focusDone) {
        if (focusDone) return@LaunchedEffect
        val idx = messages.indexOfFirst { it.id == focusMessageId }
        if (idx >= 0) {
            listState.scrollToItem(idx)
            holdAt = messages.size
            lit = focusMessageId
            focusDone = true
        } else if (!loading) {
            focusDone = true // not in this chat any more: show the end as usual
        }
    }
    LaunchedEffect(lit) {
        if (lit != null) {
            delay(2_500)
            lit = null
        }
    }
    val lastText = messages.lastOrNull()?.text?.length ?: 0
    LaunchedEffect(messages.size, lastText, phase, pending.size, focusDone) {
        if (!focusDone) return@LaunchedEffect
        if (holdAt >= 0 && messages.size <= holdAt && pending.isEmpty() && phase == Phase.IDLE) return@LaunchedEffect
        holdAt = -1
        if (messages.isNotEmpty() || pending.isNotEmpty()) listState.animateScrollToItem(messages.size + pending.size)
    }
    // The keyboard opening shrinks the list: a chat read to its end stays at its end (the last words were hidden
    // under the composer before).
    LaunchedEffect(listState) {
        var wasAtEnd = true
        var lastH = 0
        snapshotFlow { listState.layoutInfo.viewportSize.height to !listState.canScrollForward }.collect { (h, atEnd) ->
            val shrank = lastH > 0 && h in 1 until lastH
            if (shrank && wasAtEnd && !atEnd) listState.scrollBy((lastH - h).toFloat()) else wasAtEnd = atEnd
            lastH = h
        }
    }
    val micAction = rememberMicAction {
        g.store.setCurrent(id)
        g.assistant.orbTapped()
    }
    val lastAssistantId = messages.lastOrNull()?.takeIf { it.role == "assistant" }?.id

    Page(Modifier.navigationBarsPadding().imePadding()) {
        TopBar(summary?.title?.ifBlank { null } ?: "Conversation", onBack, subtitle = summary?.model?.ifBlank { null }?.let { ModelChoice.label(providers, summary.provider, it) }) {
            Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                Orb(phase, level, Modifier.size(44.dp), dimmed = !online && phase == Phase.IDLE)
            }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairline))
        if (!online && id in cachedThreads) {
            SavedCopyLine(cachedAt ?: summary?.updatedAt ?: 0L, Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        }
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fadeEdges(bottom = listState.canScrollForward),
            contentPadding = PaddingValues(horizontal = PageEdge, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (loading && messages.isEmpty()) {
                item {
                    Box(Modifier.fillMaxWidth().padding(top = 60.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(22.dp), color = J.accent, strokeWidth = 1.6.dp)
                    }
                }
            }
            items(messages, key = { it.id }) { m ->
                val glow by animateFloatAsState(if (lit == m.id) 0.1f else 0f, J.slow(), label = "lit")
                val itemModifier = Modifier.animateItem().background(J.accent.copy(alpha = glow), J.r6)
                val local = OfflineRouting.isLocal(m)
                if (m.role == "user") {
                    Column(itemModifier.fillMaxWidth()) {
                        UserMessage(m, onCopy = { copyText(ctx, m.text) }, rule = m.id != messages.first().id)
                        // Held for the PC: when it sends, or why it didn't.
                        if (local) HeldCaption(m)
                    }
                } else {
                    val streaming = phase == Phase.THINKING && m == messages.last()
                    val canRetry = m.id == lastAssistantId && online && phase != Phase.THINKING && !local
                    Column(itemModifier) {
                        AssistantBubble(
                            m, streaming,
                            onCopy = { copyText(ctx, m.text) },
                            onRetry = if (canRetry) ({ g.assistant.retry(id) }) else null,
                        )
                        // Answered while the PC was out of reach: it isn't in the PC's copy of this chat.
                        if (local) {
                            Text("Answered on this phone", style = JType.caption, modifier = Modifier.padding(top = 6.dp))
                            HoldOfferChip(m)
                        }
                    }
                }
            }
            items(pending.size, key = { "pending-$it" }) { i ->
                val p = pending[i]
                Column(Modifier.fillMaxWidth().animateItem(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairline))
                    Text(p.text, style = JType.body.copy(color = J.textQuiet), modifier = Modifier.fillMaxWidth())
                    if (i == pending.lastIndex) ConnectingLine(p.desktopName)
                }
            }
            // Sent while Argus was still answering: waiting on the PC for its turn (and any restored from a backup).
            item(key = "queued") { QueuedMessages(id, Modifier.animateItem(), withRestored = true) }
            if (phase == Phase.LISTENING) {
                item {
                    Text(partial.ifBlank { "Listening…" }, style = JType.body.copy(color = J.textQuiet))
                }
            }
        }
        InputBar(
            text = input,
            onText = { input = it },
            onSend = {
                val t = input
                input = ""
                holdAt = -1
                g.store.setCurrent(id)
                threadScope.launch { attach.send(ctx, t) }
            },
            phase = phase,
            onMic = micAction,
            // On the page's own edges, like the messages above it.
            modifier = Modifier.padding(horizontal = PageEdge, vertical = 10.dp),
            placeholder = "Reply…",
            attach = attach,
        )
    }
}

/** Your message: attachments above a bubble. Long-press for Copy. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun UserMessage(m: ChatMessage, onCopy: () -> Unit, modifier: Modifier = Modifier, rule: Boolean = true) {
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // The rule between exchanges; the first turn sits right under the top bar's own line, so it has none.
        if (rule) Box(Modifier.fillMaxWidth().padding(bottom = 4.dp).height(1.dp).background(J.hairline))
        AttachmentStrip(m.attachments.orEmpty())
        if (m.text.isNotBlank()) {
            Box {
                Text(
                    m.text,
                    style = JType.body.copy(color = J.textDim),
                    modifier = Modifier
                        .fillMaxWidth()
                        .combinedClickable(onClick = {}, onLongClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            menu = true
                        })
                        .padding(vertical = 2.dp),
                )
                JMenu(menu, { menu = false }) {
                    JMenuItem("Copy", JIcons.Copy, {
                        menu = false
                        onCopy()
                    })
                }
            }
        }
    }
}

/** Argus's message. Long-press for Copy, and Try again on the last one. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AssistantBubble(m: ChatMessage, streaming: Boolean, onCopy: () -> Unit, onRetry: (() -> Unit)?, modifier: Modifier = Modifier) {
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    Box(modifier.fillMaxWidth()) {
        AssistantMessage(
            m, streaming,
            selectable = false,
            modifier = Modifier.combinedClickable(
                interactionSource = null,
                indication = null,
                onClick = {},
                onLongClick = {
                    if (m.text.isBlank() && onRetry == null) return@combinedClickable
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    menu = true
                },
            ),
        )
        JMenu(menu, { menu = false }) {
            if (m.text.isNotBlank()) {
                JMenuItem("Copy", JIcons.Copy, {
                    menu = false
                    onCopy()
                })
            }
            if (onRetry != null) {
                JMenuItem("Try again", JIcons.Refresh, {
                    menu = false
                    onRetry()
                })
            }
        }
    }
}
