package dev.jarvis.app.ui.chat

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.foundation.text.selection.SelectionContainer
import dev.jarvis.app.calendar.CalState
import dev.jarvis.app.lists.ListsState
import dev.jarvis.app.lists.OpKind
import dev.jarvis.app.assistant.HeldMessage
import dev.jarvis.app.share.ShareReader
import dev.jarvis.app.share.ShareRules
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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
    val held = box.items.firstOrNull { it.localMessageId == question.id } ?: return
    HeldActions(held, modifier)
}

/** Still reachable if the original chat is gone or the user has paired another PC. */
@Composable
fun OutboxReview() {
    val g = LocalContext.current.graph
    val box by g.outbox.state.collectAsStateWithLifecycle()
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    var revision by remember { mutableStateOf(0) }
    val held by produceState(emptyList<HeldEdits>(), pairing?.owner, revision) {
        value = withContext(Dispatchers.IO) {
            g.lists.heldChanges().map { (record, s) ->
                HeldEdits("List", listChanges(s)) { g.lists.discardChanges(record, s) }
            } + g.calendar.heldChanges().map { (record, s) ->
                HeldEdits("Calendar", calendarChanges(s)) { g.calendar.discardChanges(record, s) }
            }
        }
    }
    if (box.items.isEmpty() && held.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        dev.jarvis.app.ui.components.SectionLabel("Outbox")
        for (changes in held) key(changes) { HeldChanges(changes) { revision++ } }
        for (item in box.items) key(item.id) {
            Column {
                if (item.text.isNotBlank()) Text(item.text, style = JType.body, maxLines = 3, overflow = TextOverflow.Ellipsis)
                if (item.fileNames.isNotEmpty()) Text(item.fileNames.joinToString(), style = JType.small)
                HeldActions(item)
            }
        }
    }
}

private class HeldEdits(val type: String, val changes: List<String>, val discard: () -> Unit)

private fun listChanges(state: ListsState) = state.ops.map { op ->
    val list = state.server.find { it.id == op.listId }
    val listName = list?.name ?: state.ops.find { it.listId == op.listId && it.name != null }?.name ?: op.listId
    val item = op.text ?: list?.items?.find { it.id == op.itemId }?.text ?: op.itemId
    val action = when (op.kind) {
        OpKind.DONE -> if (op.done == true) "Check" else "Uncheck"
        OpKind.TEXT -> "Edit"
        else -> op.kind.replaceFirstChar { it.uppercase() }
    }
    listOfNotNull(listName, action, item).joinToString(" · ")
}

private fun calendarChanges(state: CalState): List<String> {
    val format = java.text.DateFormat.getDateTimeInstance()
    fun time(at: Long) = format.format(java.util.Date(at))
    return state.ops.map { op ->
        val old = state.server.find { it.eventId == op.eventId }
        val f = op.fields
        listOfNotNull(
            op.kind.replaceFirstChar { it.uppercase() }, op.scope, f.title ?: old?.title ?: op.eventId,
            (f.start ?: op.occurrence ?: old?.start)?.let(::time), f.end?.let { "Ends ${time(it)}" },
            f.location, f.notes, f.allDay?.let { if (it) "All day" else "Timed" },
            f.alerts?.let { "Alerts in minutes ${it.joinToString()}" }, f.repeat?.freq,
            "Stop repeating".takeIf { f.stopRepeat },
        ).joinToString(" · ")
    }
}

@Composable
private fun HeldChanges(held: HeldEdits, done: () -> Unit) {
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("${held.type} changes held on this phone (${held.changes.size})", style = JType.body)
        Text("The original pairing is unavailable. Check the PC before re-entering these changes.", style = JType.caption)
        if (open) {
            SelectionContainer { Text(held.changes.joinToString("\n"), style = JType.small) }
            if (confirm) Text("Remove these saved changes from this phone?", style = JType.caption)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CaptionAction(if (confirm) "Cancel" else "Close") { if (confirm) confirm = false else open = false }
                CaptionAction(if (confirm) "Confirm discard" else "Discard changes") {
                    if (!confirm) confirm = true
                    else scope.launch {
                        withContext(Dispatchers.IO) { held.discard() }
                        done()
                    }
                }
            }
        } else CaptionAction("Review changes") { open = true }
    }
}

@Composable
private fun HeldActions(held: HeldMessage, modifier: Modifier = Modifier) {
    val g = LocalContext.current.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    if (!held.belongsTo(pairing?.owner)) {
        Column(modifier) {
            val reason = if (held.owner == null) "Original PC unknown." else "From a different pairing."
            Text("$reason This message won’t be sent. Share it again to choose a new destination.", style = JType.caption)
            CaptionAction("Cancel") { g.assistant.cancelHeld(held.id) }
        }
        return
    }
    val pcName = when (val c = conn) {
        is ConnState.Offline -> c.desktopName
        is ConnState.Connecting -> c.desktopName
        is ConnState.Idle -> c.desktopName
        is ConnState.Rejected -> c.desktopName
        is ConnState.Connected -> c.desktopName
        ConnState.Unpaired -> null
    }
    if (held.state == HeldState.MISSING_FILES) {
        Reattach(held, modifier)
        return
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

@Composable
private fun Reattach(held: HeldMessage, modifier: Modifier) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    var error by remember(held.id) { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) scope.launch {
            val ok = withContext(Dispatchers.IO) {
                runCatching {
                    val (picked, warnings) = ShareRules.screen(uris.map { describe(ctx, it) })
                    if (warnings.isNotEmpty()) return@runCatching false
                    val files = ShareReader.uploads(ctx.contentResolver, picked, held.text.length)
                    g.outbox.reattach(held.id, files)
                }.getOrDefault(false)
            }
            if (ok) g.assistant.flushOutbox()
            else error = "Choose the original files in the order shown."
        }
    }
    Column(modifier.padding(top = 6.dp)) {
        Text(error ?: OutboxRules.caption(held, null), style = JType.caption.copy(color = J.warm))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CaptionAction("Reattach") {
                runCatching { picker.launch(PICK_TYPES) }.onFailure { error = "No file picker available." }
            }
            CaptionAction("Cancel") { g.assistant.cancelHeld(held.id) }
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
