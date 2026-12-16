package dev.jarvis.app.ui.components

import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.ripple
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jarvis.app.assistant.Haptic
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConnStatus
import android.text.format.DateFormat
import androidx.compose.ui.platform.LocalContext
import dev.jarvis.app.net.ToolCallView
import dev.jarvis.app.net.ToolStatus
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType

fun View.haptic(kind: Haptic) {
    // "Listening" is the one cue that has to be felt (the phone may be at the ear or in a hand by the side), and
    // One UI plays GESTURE_START faintly or not at all, so it's a real short click on the vibrator.
    if (kind == Haptic.START) {
        val vib = runCatching { context.getSystemService(android.os.VibratorManager::class.java)?.defaultVibrator }.getOrNull()
        if (vib != null && vib.hasVibrator()) {
            runCatching { vib.vibrate(android.os.VibrationEffect.createPredefined(android.os.VibrationEffect.EFFECT_CLICK)) }
                .onSuccess { return }
        }
    }
    performHapticFeedback(
        when (kind) {
            Haptic.START -> HapticFeedbackConstants.GESTURE_START
            Haptic.SUCCESS -> HapticFeedbackConstants.CONFIRM
            Haptic.REJECT -> HapticFeedbackConstants.REJECT
            Haptic.TICK -> HapticFeedbackConstants.CLOCK_TICK
        },
    )
}

/** Press feedback: a gentle scale-down, no Material ripple blob. */
@Composable
fun Modifier.pressable(onClick: () -> Unit, enabled: Boolean = true, role: Role = Role.Button, bounded: Boolean = true): Modifier {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val s by androidx.compose.animation.core.animateFloatAsState(if (pressed) 0.96f else 1f, J.fast(), label = "press")
    return this
        .scale(s)
        .clickable(source, ripple(bounded = bounded, color = J.text), enabled = enabled, role = role, onClick = onClick)
}

@Composable
fun IconBtn(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = J.textDim,
    size: Dp = 44.dp,
    iconSize: Dp = 22.dp,
    background: Color = Color.Transparent,
) {
    Box(
        modifier
            // At least 48 dp to touch (the circle itself stays [size]).
            .minimumInteractiveComponentSize()
            .size(size)
            .clip(CircleShape)
            .background(background)
            .pressable(onClick, bounded = true),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription, tint = tint, modifier = Modifier.size(iconSize))
    }
}

/**
 * The one main action of a screen, sheet or row (desktop .btn--primary): filled, 6 dp corners, 48 dp tall. Not
 * available yet (nothing typed): an empty outline with quiet text rather than a murky fill.
 */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    color: Color = J.accent,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    loading: Boolean = false,
    contentColor: Color = if (color == J.warm) J.onWarm else J.onAccent,
) {
    val on = enabled || loading
    val fg = if (on) contentColor else J.textQuiet
    Row(
        modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .then(if (on) Modifier.background(color) else Modifier.border(1.dp, J.hairlineStrong, J.r6))
            .pressable(onClick, enabled = enabled && !loading)
            .padding(horizontal = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (loading) {
            CircularProgressIndicator(Modifier.size(16.dp), color = fg, strokeWidth = 1.8.dp)
            Spacer(Modifier.width(10.dp))
        } else if (icon != null) {
            Icon(icon, null, tint = fg, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
        }
        Text(text, style = JType.heading.copy(color = fg), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Every other action (desktop .btn--secondary): an outline on the background, same size as the primary. */
@Composable
fun SecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    color: Color = J.text,
    enabled: Boolean = true,
    /** The outline: a danger action passes a red one. */
    edge: Color = J.lineControl,
) {
    Row(
        modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .border(1.dp, edge, J.r6)
            .pressable(onClick, enabled = enabled)
            .padding(horizontal = 16.dp)
            .alpha(if (enabled) 1f else 0.45f),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (icon != null) {
            Icon(icon, null, tint = if (color == J.text) J.textDim else color, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
        }
        Text(text, style = JType.heading.copy(color = color), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** A destructive action: outlined in red, never filled (desktop .btn--danger). */
@Composable
fun DangerButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, icon: ImageVector? = null, enabled: Boolean = true) =
    SecondaryButton(text, onClick, modifier, icon = icon, color = J.danger, enabled = enabled, edge = J.danger.copy(alpha = 0.55f))

/** A heading inside a page ("Connection", "Voice"): serif, sentence case, like the desktop's settings. */
@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, style = JType.section, modifier = modifier.padding(bottom = 8.dp).semantics { heading() })
}

/** One 1 dp hairline across the width: how sections and rows are divided (no boxes). */
@Composable
fun Hairline(modifier: Modifier = Modifier, color: Color = J.hairline) {
    Box(modifier.fillMaxWidth().height(1.dp).background(color))
}

/**
 * A plain framed area for something that must stand apart (a field, a code block): the background a step up, a
 * hairline edge, small corners. No gradient, no lit edge.
 */
fun Modifier.glass(shape: Shape = J.r6, fill: Color = J.surface): Modifier = this
    .clip(shape)
    .background(fill)
    .border(1.dp, J.hairlineStrong, shape)

/**
 * A group of rows (a settings section): on the page background under one hairline; the rows divide themselves.
 * No line below, so two groups in a row never draw a double rule. Was a rounded card.
 */
@Composable
fun Card(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    androidx.compose.foundation.layout.Column(modifier.fillMaxWidth()) {
        Hairline()
        content()
    }
}

@Composable
fun StatusDot(color: Color, pulse: Boolean = false, size: Dp = 7.dp) {
    val a = if (pulse) {
        val t = rememberInfiniteTransition(label = "dot")
        t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(900, easing = J.ease), RepeatMode.Reverse), label = "a").value
    } else {
        1f
    }
    Box(Modifier.size(size).alpha(a).clip(CircleShape).background(color))
}

fun connColor(s: ConnState): Color = when (s) {
    is ConnState.Connected -> J.success
    is ConnState.Connecting -> J.accent
    is ConnState.Offline -> if (s.needsRepair) J.danger else J.warm
    is ConnState.Idle -> J.warm
    is ConnState.Rejected -> J.danger
    ConnState.Unpaired -> J.textFaint
}

@Composable
fun connLabel(s: ConnState): String =
    ConnStatus.pill(s, System.currentTimeMillis(), DateFormat.is24HourFormat(LocalContext.current))

/** The connection, as a coloured dot and the PC's name (no pill): tap to act on it. */
@Composable
fun StatusPill(state: ConnState, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val color by animateColorAsState(connColor(state), J.med(), label = "pill")
    Row(
        modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .pressable(onClick)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StatusDot(color, pulse = state is ConnState.Connecting)
        Spacer(Modifier.width(8.dp))
        Text(connLabel(state), style = JType.small.copy(color = J.text), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** What Argus did, one quiet line per tool (desktop .tool-line): a mark for how it went, then its label. */
@Composable
fun ToolChips(calls: List<ToolCallView>, modifier: Modifier = Modifier) {
    if (calls.isEmpty()) return
    androidx.compose.foundation.layout.Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        calls.forEach { ToolChip(it) }
    }
}

@Composable
fun ToolChip(call: ToolCallView) {
    val (color, icon) = when (call.status) {
        ToolStatus.DONE -> J.success to JIcons.Check
        ToolStatus.ERROR -> J.danger to JIcons.Close
        ToolStatus.DENIED -> J.textQuiet to JIcons.Close
        ToolStatus.PENDING_CONFIRMATION -> J.warm to null
        else -> J.accent to null
    }
    Row(
        Modifier
            .heightIn(min = 26.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(14.dp), contentAlignment = Alignment.Center) {
            when {
                call.status == ToolStatus.RUNNING -> CircularProgressIndicator(Modifier.size(11.dp), color = color, strokeWidth = 1.4.dp, trackColor = J.hairline)
                icon != null -> Icon(icon, null, tint = color, modifier = Modifier.size(13.dp))
                else -> StatusDot(color, pulse = true, size = 6.dp)
            }
        }
        Spacer(Modifier.width(8.dp))
        val label = call.label.ifBlank { call.name.replace('_', ' ') }
        val state = when (call.status) {
            ToolStatus.ERROR -> " · failed"
            ToolStatus.DENIED -> " · declined"
            ToolStatus.PENDING_CONFIRMATION -> " · waiting for your OK"
            else -> ""
        }
        val style = JType.caption.copy(color = J.textQuiet)
        val (head, tail) = ToolLineText.split(label)
        if (tail == null) {
            Text(label + state, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis)
        } else {
            // A job's moving part (" · step 4, Clicking “Book”") stays in view; the task before it gives way.
            BoxWithConstraints {
                val tailMax = maxWidth * 0.6f
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(head, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    Text(tail + state, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = tailMax))
                }
            }
        }
    }
}

/**
 * Pure: a tool line's label split before its progress (1.19). browser_task and computer_task report each step as
 * "Working in the browser: <task> · step 4, Clicking “Book”"; on one line a phone showed only the task, so the line
 * never seemed to move. The tail (from " · step N") is drawn after the task and keeps its room.
 */
object ToolLineText {
    private val PROGRESS = Regex(" · step \\d+")

    /** (the part before " · step N", that part onwards), or (the label, null) when it has no progress. */
    fun split(label: String): Pair<String, String?> {
        val m = PROGRESS.find(label) ?: return label to null
        if (m.range.first == 0) return label to null
        return label.substring(0, m.range.first) to label.substring(m.range.first)
    }
}

@Composable
fun RowScope.Grow() = Spacer(Modifier.weight(1f))

/** Long-press / tap menu in the app's style. Anchor it inside the Box it belongs to. */
@Composable
fun JMenu(expanded: Boolean, onDismiss: () -> Unit, content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    androidx.compose.material3.DropdownMenu(
        expanded = expanded,
        onDismissRequest = onDismiss,
        shape = J.r6,
        containerColor = J.elevated,
        border = androidx.compose.foundation.BorderStroke(1.dp, J.hairlineStrong),
        shadowElevation = 8.dp,
        tonalElevation = 0.dp,
        content = content,
    )
}

@Composable
fun JMenuItem(text: String, icon: ImageVector, onClick: () -> Unit, color: Color = J.text) {
    androidx.compose.material3.DropdownMenuItem(
        text = { Text(text, style = JType.body.copy(color = color)) },
        leadingIcon = { Icon(icon, null, tint = if (color == J.text) J.textDim else color, modifier = Modifier.size(18.dp)) },
        onClick = onClick,
        modifier = Modifier.widthIn(min = 180.dp),
    )
}
