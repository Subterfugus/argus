package dev.jarvis.app.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.text.style.TextOverflow
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.SecondaryButton
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.HeldState
import dev.jarvis.app.assistant.OutboxRules
import dev.jarvis.app.assistant.RestoredQueue
import dev.jarvis.app.graph
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.QueuedMessage
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType

/** "Send when PC is back" under an offline answer to something only the PC can do. */
@Composable
fun HoldOfferChip(reply: ChatMessage, modifier: Modifier = Modifier) {
    val g = LocalContext.current.graph
    val offers by g.assistant.holdOffers.collectAsStateWithLifecycle()
    if (reply.id !in offers) return
    SecondaryButton("Send when PC is back", { g.assistant.holdForPc(reply.id) }, modifier.padding(top = 10.dp), icon = JIcons.Clock)
}

/** Under a held question: when it sends (or why it didn't), with Cancel / Dismiss. */
@Composable
fun HeldCaption(question: ChatMessage, modifier: Modifier = Modifier) {
    val g = LocalContext.current.graph
    val box by g.outbox.state.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val held = box.items.firstOrNull { it.localMessageId == question.id } ?: return
    val pcName = when (val c = conn) {
        is ConnState.Offline -> c.desktopName
        is ConnState.Connecting -> c.desktopName
        is ConnState.Idle -> c.desktopName
        is ConnState.Rejected -> c.desktopName
        is ConnState.Connected -> c.desktopName
        ConnState.Unpaired -> null
    }
    val waiting = held.state == HeldState.HELD
    // Not sent: warm. Sent but maybe unanswered is no failure: quiet, like a waiting one.
    val tone = if (waiting || held.state == HeldState.UNANSWERED) J.textQuiet else J.warm
    val again = OutboxRules.canSendAgain(held)
    Column(modifier.padding(top = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(if (waiting) JIcons.Clock else JIcons.Info, null, tint = tone, modifier = Modifier.size(13.dp))
            Spacer(Modifier.width(6.dp))
            Text(
                OutboxRules.caption(held, pcName),
                style = JType.caption.copy(color = tone),
                modifier = Modifier.weight(1f, fill = false),
            )
            if (!again) {
                Spacer(Modifier.width(10.dp))
                CaptionAction(if (waiting) "Cancel" else "Dismiss") { g.assistant.cancelHeld(held.id) }
            }
        }
        // Not sent: it can go again as a new message (a new request id), or be dismissed. Under the reason, which can
        // be a long sentence from the PC.
        if (again) {
            Row(Modifier.padding(start = 19.dp, top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CaptionAction("Send again") { g.assistant.sendHeldAgain(held.id) }
                CaptionAction("Dismiss") { g.assistant.cancelHeld(held.id) }
            }
        }
    }
}

/** The small outlined action beside a held message's note (Cancel, Send again, Dismiss). */
@Composable
private fun CaptionAction(label: String, onClick: () -> Unit) {
    Text(
        label,
        style = JType.caption.copy(color = J.text),
        maxLines = 1,
        softWrap = false,
        modifier = Modifier
            .heightIn(min = 36.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .pressable(onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
    )
}

/**
 * Messages sent while Argus was still answering in this chat: they wait on the PC and go, in order, when the
 * reply in progress ends. Shown quietly under the chat, each with a way to take it back.
 * [withRestored]: also the messages the PC restored from a backup, each with Send / Skip (a chat's own screen).
 * Home leaves them out: nothing sends them by itself, so they wait for the chat to be opened.
 */
@Composable
fun QueuedMessages(conversationId: String?, modifier: Modifier = Modifier, withRestored: Boolean = false) {
    val g = LocalContext.current.graph
    val queues by g.store.queues.collectAsStateWithLifecycle()
    val items = conversationId?.let { queues[it] }.orEmpty()
    val waiting = RestoredQueue.waiting(items)
    val restored = if (withRestored) RestoredQueue.restored(items) else emptyList()
    if (waiting.isEmpty() && restored.isEmpty()) return
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (q in restored) RestoredMessage(q)
        for (q in waiting) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    q.text.ifBlank { q.attachments.orEmpty().joinToString(", ") { it.name } },
                    style = JType.body.copy(color = J.textQuiet),
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                IconBtn(
                    JIcons.Close,
                    "Remove waiting message",
                    onClick = { g.assistant.removeQueued(q.conversationId, q.id) },
                    tint = J.textQuiet,
                    iconSize = 16.dp,
                )
            }
        }
        RestoredQueue.waitingCaption(items)?.let { caption ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(JIcons.Clock, null, tint = J.textQuiet, modifier = Modifier.size(13.dp))
                Spacer(Modifier.width(6.dp))
                Text(caption, style = JType.caption.copy(color = J.textQuiet))
            }
        }
    }
}

/**
 * A message the PC restored from a backup: it may have been sent before, so it waits for the owner. Send puts it in
 * the PC's sending order (a refusal shows the PC's words as a notice); Skip drops it. No other way to remove it.
 */
@Composable
private fun RestoredMessage(q: QueuedMessage) {
    val g = LocalContext.current.graph
    var busy by remember(q.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            q.text.ifBlank { q.attachments.orEmpty().joinToString(", ") { it.name } },
            style = JType.body.copy(color = J.textQuiet),
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
        Text(RestoredQueue.NOTE, style = JType.caption.copy(color = J.textDim))
        Row(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SecondaryButton(
                "Send",
                {
                    busy = true
                    g.assistant.releaseQueued(q.conversationId, q.id) { busy = false }
                },
                Modifier.weight(1f),
                enabled = !busy,
            )
            SecondaryButton(
                "Skip",
                {
                    busy = true
                    g.assistant.removeQueued(q.conversationId, q.id) { busy = false }
                },
                Modifier.weight(1f),
                enabled = !busy,
            )
        }
    }
}
