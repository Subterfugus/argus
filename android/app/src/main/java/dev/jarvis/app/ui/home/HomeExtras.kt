package dev.jarvis.app.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Icon
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.Sources
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.TimerKinds
import dev.jarvis.app.ui.components.JMenu
import dev.jarvis.app.ui.components.JMenuItem
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlinx.coroutines.delay

/** "Next up": the soonest pending timer, reminder or routine, and how far off it is. */
object NextUp {
    fun pick(timers: List<TimerInfo>, now: Long): TimerInfo? =
        timers.filter { !it.paused && it.dueAt > now - 60_000 }.minByOrNull { it.dueAt }

    fun label(t: TimerInfo): String {
        val name = t.label.trim().ifBlank {
            when {
                t.call != null -> t.call.purpose.trim().ifBlank { "Argus calls you" }
                t.kind == TimerKinds.TIMER -> "Timer"
                t.kind == TimerKinds.ROUTINE -> t.prompt?.trim()?.takeIf { it.isNotBlank() } ?: "Routine"
                else -> "Reminder"
            }
        }
        // A scheduled call to the user reads as one, like on the PC.
        return if (t.call != null) "Call: $name" else name
    }

    /** A reminder that phones the user when it goes unanswered says so, as the PC's Activity row does. */
    fun note(t: TimerInfo): String? =
        if (t.call == null && (t.callAfterMin ?: 0) > 0) "Calls you if unanswered" else null

    /** "now", "in 40 min", "in 2 h 5 min", "at 6:30 PM", "tomorrow at 8:00 AM", "Fri at 8:00 AM", "Dec 3". */
    fun countdown(dueAt: Long, now: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
        val d = dueAt - now
        if (d <= 30_000) return "now"
        if (d < 60_000) return "in under a minute"
        val mins = ((d + 59_999) / 60_000).toInt()
        if (mins < 60) return "in $mins min"
        if (mins < 6 * 60) {
            val h = mins / 60
            val m = mins % 60
            return if (m == 0) "in $h h" else "in $h h $m min"
        }
        val due = Instant.ofEpochMilli(dueAt).atZone(zone)
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val time = due.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale))
        val days = ChronoUnit.DAYS.between(today, due.toLocalDate())
        return when {
            days == 0L -> "at $time"
            days == 1L -> "tomorrow at $time"
            days < 7 -> "${due.format(DateTimeFormatter.ofPattern("EEE", locale))} at $time"
            else -> due.format(DateTimeFormatter.ofPattern("MMM d", locale))
        }
    }
}

/** "Continue: <title>" — a chat you were just having on the PC. */
object Handoff {
    const val WINDOW_MS = 10 * 60_000L

    /** The most recent open chat touched in the last 10 minutes (before checking who touched it). */
    fun candidate(conversations: List<ConversationSummary>, now: Long, exclude: String? = null): ConversationSummary? =
        conversations
            .filter { !it.settled && it.id != exclude && it.messageCount > 0 && it.updatedAt in (now - WINDOW_MS)..(now + 60_000) }
            .maxByOrNull { it.updatedAt }

    /** True when the chat's last user message came from somewhere other than a phone. */
    fun fromPc(messages: List<ChatMessage>): Boolean {
        val lastUser = messages.lastOrNull { it.role == "user" } ?: return false
        return !Sources.isPhone(lastUser.source)
    }
}

/** Ticks [now] so countdowns stay fresh: every second in the last minute, else every 15 s. */
@Composable
fun rememberNow(target: Long?): Long {
    val now by produceState(System.currentTimeMillis(), target) {
        while (true) {
            value = System.currentTimeMillis()
            val left = (target ?: Long.MAX_VALUE) - value
            delay(if (left in 0..90_000) 1_000 else 15_000)
        }
    }
    return now
}

@Composable
fun NextUpLine(timer: TimerInfo, onSnooze: () -> Unit, onSkip: () -> Unit, onCancel: () -> Unit, modifier: Modifier = Modifier, onPause: () -> Unit = {}) {
    val now = rememberNow(timer.dueAt)
    var menu by remember { mutableStateOf(false) }
    val label = NextUp.label(timer)
    val whenText = NextUp.countdown(timer.dueAt, now)
    // A scheduled call: view, pause or delete here; it's set up and changed on the PC.
    val isCall = timer.call != null
    val note = NextUp.note(timer)
    Box(modifier) {
        Column(
            Modifier
                .heightIn(min = 48.dp)
                .clip(J.r6)
                .pressable({ menu = true })
                .padding(horizontal = 12.dp, vertical = 8.dp)
                .semantics(mergeDescendants = true) {
                    contentDescription = "Next up: $label, $whenText${note?.let { ". ${it}" }.orEmpty()}. Tap to ${if (isCall) "pause or delete" else "snooze or cancel"}."
                },
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(if (isCall) JIcons.Phone else JIcons.Clock, null, tint = J.textDim, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(9.dp))
                // The name gives way; the countdown always shows.
                Text(label, style = JType.small.copy(color = J.text), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                Spacer(Modifier.width(8.dp))
                Text(whenText, style = JType.small.copy(color = J.textQuiet), maxLines = 1)
            }
            note?.let { Text(it, style = JType.caption.copy(color = J.textQuiet), maxLines = 1) }
        }
        JMenu(menu, { menu = false }) {
            if (isCall) {
                JMenuItem("Pause", JIcons.Clock, {
                    menu = false
                    onPause()
                })
            } else {
                JMenuItem("Snooze 10 min", JIcons.Clock, {
                    menu = false
                    onSnooze()
                })
            }
            // A repeating item: skip just this run, or stop the series (undo is on the PC's Activity page).
            if (timer.repeat != null && !isCall) {
                JMenuItem("Skip this time", JIcons.Clock, {
                    menu = false
                    onSkip()
                })
            }
            JMenuItem(if (isCall) "Delete" else if (timer.repeat != null) "Stop repeating" else "Cancel", JIcons.Close, {
                menu = false
                onCancel()
            }, color = J.danger)
        }
    }
}

/** Continue chip and the quiet "Brief me" action, side by side. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HomeActions(
    handoff: ConversationSummary?,
    onContinue: (String) -> Unit,
    onDismissHandoff: () -> Unit,
    showBrief: Boolean,
    onBrief: () -> Unit,
    modifier: Modifier = Modifier,
    onParking: ((save: Boolean) -> Unit)? = null,
) {
    if (handoff == null && !showBrief && onParking == null) return
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (handoff != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                SecondaryButton(
                    "Continue: ${handoff.title.ifBlank { "your chat" }}",
                    { onContinue(handoff.id) },
                    Modifier.widthIn(max = 260.dp),
                    icon = JIcons.Monitor,
                )
                IconBtn(JIcons.Close, "Dismiss", onDismissHandoff, tint = J.textQuiet, iconSize = 16.dp)
            }
        }
        if (showBrief) SecondaryButton("Brief me", onBrief, icon = JIcons.Sun)
        if (onParking != null) ParkingChip(onParking)
    }
}
