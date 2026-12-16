package dev.jarvis.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.pc.BrowserJobText
import dev.jarvis.app.pc.ComputerUseText
import dev.jarvis.app.ui.components.DangerButton
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.launch

/** Whether [PcLine] is showing (the screens under it then leave the status bar to it). */
@Composable
fun pcLineShown(): Boolean {
    val pc = LocalContext.current.graph.pc
    val s by pc.computer.collectAsStateWithLifecycle()
    val b by pc.browser.collectAsStateWithLifecycle()
    return s != null || b != null
}

/** What the line shows: Argus on the PC's screen, else a browser job (1.19). */
private data class PcLineView(val title: String, val detail: String, val asking: Boolean, val conversationId: String?, val browser: Boolean)

/**
 * The quiet line at the top of the app while Argus uses the PC's screen (1.15): what it's doing and how far it got,
 * Stop, and a tap opens the chat it's working for. No banner, no card: a line of text over a hairline. Since 1.19 also
 * while a browser job runs in Argus's browser on the PC (the screen task wins when both run).
 */
@Composable
fun PcLine(onOpenChat: (String) -> Unit) {
    val g = LocalContext.current.graph
    val screen by g.pc.computer.collectAsStateWithLifecycle()
    val job by g.pc.browser.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val pcName = g.pc.pcName()
    val state = screen?.let { PcLineView(ComputerUseText.title(pcName), ComputerUseText.detail(it), it.phase == "asking", it.conversationId, browser = false) }
        ?: job?.let { PcLineView(BrowserJobText.title(pcName, it), BrowserJobText.detail(it), false, it.conversationId, browser = true) }
    // Keeps the last task on screen while the line folds away.
    val last = remember { arrayOfNulls<PcLineView>(1) }
    state?.let { last[0] = it }
    AnimatedVisibility(
        state != null,
        enter = expandVertically(J.med()) + fadeIn(J.med()),
        exit = shrinkVertically(J.med()) + fadeOut(J.fast()),
    ) {
        val s = state ?: last[0] ?: return@AnimatedVisibility
        Column(Modifier.fillMaxWidth().background(J.bg).statusBarsPadding()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp)
                    .pressable({ s.conversationId?.takeIf { it.isNotBlank() }?.let(onOpenChat) }, bounded = true)
                    .padding(start = 20.dp, end = 12.dp, top = 4.dp, bottom = 4.dp)
                    .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusDot(if (s.asking) J.warm else J.accent, pulse = !s.asking, size = 7.dp)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(s.title, style = JType.small.copy(color = J.text), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(s.detail, style = JType.caption.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Spacer(Modifier.width(12.dp))
                DangerButton("Stop", {
                    scope.launch { runCatching { if (s.browser) g.pc.stopBrowser() else g.pc.stop() }.onFailure { g.assistant.notice("Couldn't reach your PC to stop it.") } }
                })
            }
            Hairline()
        }
    }
}
