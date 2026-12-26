package dev.jarvis.app.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.JMenu
import dev.jarvis.app.ui.components.JMenuItem
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jarvis.app.assistant.OfflineRouting
import dev.jarvis.app.assistant.PendingAsk
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.ui.components.Markdown
import dev.jarvis.app.ui.components.ToolChips
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType

/** Last user message and everything the assistant said after it. */
fun latestExchange(messages: List<ChatMessage>): Pair<ChatMessage?, List<ChatMessage>> {
    val lastUser = messages.indexOfLast { it.role == "user" }
    if (lastUser < 0) return null to messages.filter { it.role == "assistant" }.takeLast(1)
    return messages[lastUser] to messages.drop(lastUser + 1).filter { it.role == "assistant" }
}

@Composable
fun ThinkingDots(modifier: Modifier = Modifier) {
    val t = rememberInfiniteTransition(label = "dots")
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        repeat(3) { i ->
            val a by t.animateFloat(
                0.2f, 1f,
                infiniteRepeatable(tween(560, delayMillis = i * 160, easing = J.ease), RepeatMode.Reverse),
                label = "d$i",
            )
            Box(Modifier.size(6.dp).alpha(a).clip(CircleShape).background(J.accent))
        }
    }
}

@Composable
fun AssistantMessage(
    m: ChatMessage,
    streaming: Boolean,
    modifier: Modifier = Modifier,
    selectable: Boolean = true,
    /** On the reply's words only (not its widgets): the Assist sheet keeps them in view with it. */
    textModifier: Modifier = Modifier,
) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        val calls = m.toolCalls.orEmpty()
        val chips = calls.filterNot(::isRenderedVisual)
        if (chips.isNotEmpty()) ToolChips(chips)
        val follow = widgetsFollowText(calls)
        if (!follow) VisualsBlock(calls)
        when {
            m.text.isNotBlank() -> Box(textModifier) { Markdown(m.text, selectable = selectable) }
            !m.error.isNullOrBlank() -> Unit
            streaming -> ThinkingDots(Modifier.padding(vertical = 8.dp))
        }
        if (follow) VisualsBlock(calls)
        if (!streaming && !m.modelLabel.isNullOrBlank()) {
            Text(m.modelLabel, style = JType.small.copy(color = J.textQuiet))
        }
        // A failed turn's reply is already the plain sentence the PC wrote; don't say it twice (as the desktop does).
        if (!m.error.isNullOrBlank() && m.error.trim() != m.text.trim()) {
            Text(m.error, style = JType.small.copy(color = J.danger))
        }
    }
}

/** The home/overlay exchange: your words (dim) above the reply. */
@Composable
fun Exchange(
    user: ChatMessage?,
    replies: List<ChatMessage>,
    phase: Phase,
    partial: String,
    modifier: Modifier = Modifier,
    center: Boolean = false,
    /** A request held while the PC is reached: shown as the question, with "Connecting to <PC>…" below. */
    waiting: PendingAsk? = null,
    /** Passed to the last reply's words (see [AssistantMessage]). */
    replyTextModifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        val listening = phase == Phase.LISTENING
        val userText = if (listening) partial else waiting?.text ?: user?.text.orEmpty()
        AnimatedContent(
            targetState = userText to listening,
            transitionSpec = { fadeIn(J.med()) togetherWith fadeOut(J.fast()) },
            label = "user",
        ) { (text, isLive) ->
            when {
                text.isNotBlank() -> Text(
                    text,
                    style = if (isLive) JType.display.copy(fontSize = 24.sp, lineHeight = 31.sp, color = J.text) else JType.body.copy(color = J.textQuiet),
                    textAlign = if (center) TextAlign.Center else TextAlign.Start,
                    modifier = Modifier.fillMaxWidth(),
                )
                isLive -> Text(
                    "Listening…",
                    style = JType.display.copy(fontSize = 24.sp, color = J.textQuiet),
                    textAlign = if (center) TextAlign.Center else TextAlign.Start,
                    modifier = Modifier.fillMaxWidth(),
                )
                else -> Spacer(Modifier.height(0.dp))
            }
        }
        val attachments = user?.attachments.orEmpty()
        if (!listening && waiting == null && attachments.isNotEmpty()) {
            AttachmentStrip(attachments, Modifier.fillMaxWidth())
        }
        if (!listening && waiting == null && user != null && OfflineRouting.isLocal(user)) HeldCaption(user)
        if (waiting != null && !listening) {
            ConnectingLine(waiting.desktopName)
        } else if (!listening) {
            val showThinking = phase == Phase.THINKING && replies.none { it.text.isNotBlank() || !it.toolCalls.isNullOrEmpty() }
            replies.forEachIndexed { i, r ->
                AssistantMessage(r, streaming = phase == Phase.THINKING, textModifier = if (i == replies.lastIndex) replyTextModifier else Modifier)
                if (OfflineRouting.isLocal(r)) HoldOfferChip(r)
            }
            if (showThinking) ThinkingDots(Modifier.padding(vertical = 6.dp))
        }
    }
}

/** Text field + send, with the big mic button beside it. */
@Composable
fun InputBar(
    text: String,
    onText: (String) -> Unit,
    onSend: () -> Unit,
    phase: Phase,
    onMic: () -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "Ask Argus…",
    micSize: Dp = 52.dp,
    /** The paperclip (pick a file or photo, or take one); null = no attaching here. */
    attach: ComposerFiles? = null,
) {
    var focused by remember { mutableStateOf(false) }
    var attachMenu by remember { mutableStateOf(false) }
    val canSend = text.isNotBlank() || attach?.isEmpty == false
    Column(modifier.fillMaxWidth()) {
    if (attach != null) AttachedFiles(attach, Modifier.padding(start = 8.dp, bottom = 8.dp))
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier
                .weight(1f)
                .heightIn(min = 52.dp)
                // Home's command line (desktop .home__command): a hairline edge that turns the accent on focus.
                .clip(J.r6)
                .background(J.bg)
                .border(1.dp, if (focused) J.accent.copy(alpha = 0.6f) else J.lineControl, J.r6)
                .onFocusChanged { focused = it.hasFocus }
                .padding(start = 16.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.weight(1f).padding(vertical = 14.dp)) {
                if (text.isEmpty()) Text(placeholder, style = JType.body.copy(color = J.textQuiet))
                BasicTextField(
                    value = text,
                    onValueChange = onText,
                    textStyle = JType.body,
                    cursorBrush = SolidColor(J.accent),
                    maxLines = 5,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { if (canSend) onSend() }),
                    modifier = Modifier
                        .fillMaxWidth()
                        // Hardware / Bluetooth keyboards: Enter sends, Shift+Enter inserts a newline.
                        .onPreviewKeyEvent { e ->
                            val enter = e.key == Key.Enter || e.key == Key.NumPadEnter
                            if (!enter || e.isShiftPressed) return@onPreviewKeyEvent false
                            if (e.type == KeyEventType.KeyUp && canSend) onSend()
                            true
                        }
                        .semantics { contentDescription = "Message" },
                )
            }
            if (attach != null && text.isEmpty()) {
                Box {
                    IconBtn(JIcons.Paperclip, "Attach", { attachMenu = true }, tint = J.textQuiet, iconSize = 19.dp)
                    JMenu(attachMenu, { attachMenu = false }) {
                        JMenuItem("Photo or file", JIcons.File, {
                            attachMenu = false
                            attach.pick()
                        })
                        JMenuItem("Take a photo", JIcons.Camera, {
                            attachMenu = false
                            attach.takePhoto()
                        })
                    }
                }
            }
            AnimatedVisibility(canSend, enter = scaleIn(J.fast()) + fadeIn(J.fast()), exit = scaleOut(J.fast()) + fadeOut(J.fast())) {
                Box(
                    Modifier.minimumInteractiveComponentSize().size(40.dp).clip(J.r6).background(J.accent).pressable(onSend),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(JIcons.ArrowUp, "Send", tint = J.onAccent, modifier = Modifier.size(20.dp))
                }
            }
        }
        Spacer(Modifier.width(8.dp))
        MicButton(phase, onMic, size = micSize)
    }
    }
}

@Composable
fun MicButton(phase: Phase, onClick: () -> Unit, size: Dp = 52.dp) {
    val active = phase == Phase.LISTENING || phase == Phase.SPEAKING || phase == Phase.THINKING
    val bg by animateColorAsState(if (active) J.text else J.accent, J.med(), label = "micbg")
    val label = when (phase) {
        Phase.IDLE -> "Speak"
        Phase.LISTENING -> "Stop listening"
        Phase.THINKING -> "Cancel"
        Phase.SPEAKING -> "Stop speaking"
    }
    Box(
        Modifier.size(size).clip(J.r6).background(bg).pressable(onClick).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        AnimatedContent(active, transitionSpec = { (scaleIn(J.fast()) + fadeIn(J.fast())) togetherWith (scaleOut(J.fast()) + fadeOut(J.fast())) }, label = "mic") { a ->
            Icon(if (a) JIcons.Stop else JIcons.Mic, null, tint = if (a) J.bg else J.onAccent, modifier = Modifier.size(if (a) 18.dp else 24.dp))
        }
    }
}

/** "Connecting to <PC>…" under a request that waits for the PC. */
@Composable
fun ConnectingLine(desktopName: String, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        ThinkingDots()
        Spacer(Modifier.width(10.dp))
        Text(
            if (desktopName.isBlank()) "Connecting to your PC…" else "Connecting to $desktopName…",
            style = JType.small.copy(color = J.textQuiet),
        )
    }
}

fun phaseCaption(phase: Phase, online: Boolean, connecting: Boolean = false, alwaysOn: Boolean = false): String = when (phase) {
    Phase.IDLE -> if (alwaysOn) "Always listening" else if (online) "Tap to talk" else "Tap to talk. Phone actions only"
    Phase.LISTENING -> "Listening"
    Phase.THINKING -> if (connecting) "Connecting" else "Thinking"
    Phase.SPEAKING -> "Speaking. Tap to stop"
}
