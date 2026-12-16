package dev.jarvis.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.runtime.remember
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.dp
import dev.jarvis.app.assistant.Haptic
import dev.jarvis.app.net.ProviderInfo
import dev.jarvis.app.net.Risk
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.delay

@Composable
private fun Handle() {
    Box(Modifier.padding(top = 10.dp, bottom = 6.dp).size(width = 32.dp, height = 3.dp).clip(J.r6).background(J.hairlineStrong))
}

/** confirm.request (from core) or an offline call/SMS. Warm accent = needs your attention. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConfirmSheet(
    title: String,
    detail: String,
    risk: String,
    expiresAt: Long,
    approveLabel: String,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
    source: String? = null,
    /** Only the PC may approve this one: the phone can deny, or just dismiss the sheet. */
    approveOnPc: Boolean = false,
    onDismiss: () -> Unit = onDeny,
    /** The detail is sentences (a computer task's terms), not a command or message body: plain text, no code box. */
    prose: Boolean = false,
) {
    val view = LocalView.current
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    LaunchedEffect(Unit) { view.haptic(Haptic.TICK) }
    val remaining by produceState(((expiresAt - System.currentTimeMillis()) / 1000).toInt(), expiresAt) {
        while (expiresAt > 0) {
            value = ((expiresAt - System.currentTimeMillis()) / 1000).toInt().coerceAtLeast(0)
            if (value <= 0) {
                onDismiss()
                break
            }
            delay(500)
        }
    }
    val accent = if (risk == Risk.DANGEROUS) J.warm else J.accent
    // The full window this request had when it appeared, so the countdown meter drains from full.
    val window = remember(expiresAt) { ((expiresAt - System.currentTimeMillis()) / 1000).toInt().coerceAtLeast(1) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = state,
        containerColor = J.elevated,
        shape = J.sheet,
        dragHandle = { Handle() },
        scrimColor = J.bg.copy(alpha = 0.6f),
    ) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 20.dp)) {
            // What it is, where it's from, and how long it waits: one quiet line, the status in colour.
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.heightIn(min = 24.dp)) {
                // One text, so a long source ("Computer task from Galaxy S21 FE") wraps to a second line at large
                // font sizes instead of being cut.
                val status = if (risk == Risk.DANGEROUS) "Needs your OK" else "Confirm"
                Text(
                    androidx.compose.ui.text.buildAnnotatedString {
                        withStyle(androidx.compose.ui.text.SpanStyle(color = accent)) { append(status) }
                        source?.let { append(" · " + it.replaceFirstChar { c -> c.uppercase() }) }
                    },
                    style = JType.label,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (expiresAt > 0) Text("${remaining}s", style = JType.mono.copy(fontSize = 12.sp, color = J.textQuiet), modifier = Modifier.padding(start = 8.dp).semantics { contentDescription = "$remaining seconds left" })
            }
            if (expiresAt > 0) {
                Spacer(Modifier.height(8.dp))
                // Time left, as a plain line that shortens.
                Box(Modifier.fillMaxWidth().height(2.dp).background(J.hairline).clearAndSetSemantics {}) {
                    Box(Modifier.fillMaxWidth((remaining.toFloat() / window).coerceIn(0f, 1f)).height(2.dp).background(accent.copy(alpha = 0.7f)))
                }
            }
            Spacer(Modifier.height(16.dp))
            Text(title, style = JType.title, modifier = Modifier.semantics { heading() })
            if (detail.isNotBlank() && prose) {
                Spacer(Modifier.height(10.dp))
                Text(detail, style = JType.body.copy(color = J.textDim), modifier = Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()))
            } else if (detail.isNotBlank()) {
                Spacer(Modifier.height(12.dp))
                Box(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 220.dp)
                        .glass(J.r6, J.surface2)
                        .verticalScroll(rememberScrollState())
                        .padding(12.dp),
                ) {
                    Text(detail, style = JType.mono.copy(color = J.text))
                }
            }
            if (approveOnPc) {
                Spacer(Modifier.height(12.dp))
                Text("For safety, this one can only be approved on your PC. You can still decline it here.", style = JType.small)
            }
            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SecondaryButton("Decline", onClick = {
                    view.haptic(Haptic.TICK)
                    onDeny()
                }, modifier = Modifier.weight(1f))
                PrimaryButton(if (approveOnPc) "Approve on PC" else approveLabel, onClick = {
                    view.haptic(Haptic.SUCCESS)
                    onApprove()
                }, color = accent, modifier = Modifier.weight(1f), enabled = !approveOnPc)
            }
        }
    }
}

/** Provider / model picker for new conversations. null selection = desktop default. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModelPickerSheet(
    providers: List<ProviderInfo>,
    selectedProvider: String?,
    selectedModel: String?,
    defaultLabel: String,
    onSelect: (provider: String?, model: String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = state,
        containerColor = J.elevated,
        shape = J.sheet,
        dragHandle = { Handle() },
        scrimColor = J.bg.copy(alpha = 0.6f),
    ) {
        LazyColumn(Modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 16.dp)) {
            item {
                Text("Model", style = JType.title, modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp).semantics { heading() })
                Text("For the chat on screen and new chats from this phone.", style = JType.small, modifier = Modifier.padding(horizontal = 20.dp))
                Spacer(Modifier.height(12.dp))
                PickRow("Desktop default", defaultLabel, selectedProvider == null) { onSelect(null, null) }
            }
            providers.forEach { p ->
                item(key = "h-${p.id}") {
                    Row(Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(p.label, style = JType.section.copy(fontSize = 17.sp))
                        Spacer(Modifier.width(8.dp))
                        if (!p.available) Text(p.detail ?: "unavailable", style = JType.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                p.models.forEach { m ->
                    item(key = "${p.id}/${m.id}") {
                        val sub = buildList {
                            if (m.tier == "frontier") add("frontier")
                            if (m.recommended == true) add("recommended")
                            if (m.installed == false) add("not installed")
                        }.joinToString(" · ")
                        Box(Modifier.alpha(if (p.available) 1f else 0.45f)) {
                            PickRow(m.label, sub.ifBlank { m.id }, selectedProvider == p.id && selectedModel == m.id, enabled = p.available) {
                                onSelect(p.id, m.id)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PickRow(title: String, subtitle: String, selected: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .pressable(onClick, enabled = enabled)
                .semantics { this.selected = selected }
                .heightIn(min = 56.dp)
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(title, style = JType.body.copy(color = if (selected) J.accent else J.text))
                if (subtitle.isNotBlank()) Text(subtitle, style = JType.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (selected) Icon(JIcons.Check, "Selected", tint = J.accent, modifier = Modifier.size(18.dp))
        }
        Box(Modifier.padding(start = 20.dp).fillMaxWidth().height(1.dp).background(J.hairline))
    }
}
