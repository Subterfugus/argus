package dev.jarvis.app.ui

import androidx.compose.ui.draw.shadow
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.ui.components.ConfirmSheet
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.haptic
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Confirmation sheets, transient notices and haptics shared by every Argus surface. */
@Composable
fun BoxScope.JarvisChrome() {
    val g = LocalContext.current.graph
    val view = LocalView.current
    val scope = rememberCoroutineScope()

    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        // Only the surface on screen buzzes: the app's window stays composed behind the Assist sheet, and both
        // collecting played every cue twice.
        var last = 0L
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
            g.assistant.haptics.collect {
                // The last cue is replayed to a new surface: play it only if it's fresh (the sheet opened to listen),
                // and never the same cue twice (coming back to the front replays it again).
                val fresh = android.os.SystemClock.elapsedRealtime() - it.at < 1_500
                if (fresh && it.at != last && g.prefs.prefs.value.haptics) view.haptic(it.kind)
                last = it.at
            }
        }
    }

    // Transient notice ("I didn't catch that.")
    var notice by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        g.assistant.notices.collect {
            notice = it
            delay(2_600)
            notice = null
        }
    }
    AnimatedVisibility(
        visible = notice != null,
        enter = fadeIn(J.med()) + slideInVertically(J.med()) { -it / 2 },
        exit = fadeOut(J.fast()) + slideOutVertically(J.fast()) { -it / 2 },
        modifier = Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 56.dp),
    ) {
        Row(
            Modifier
                .padding(horizontal = 20.dp)
                .shadow(8.dp, J.r6)
                .clip(J.r6)
                .background(J.elevated)
                .border(1.dp, J.hairlineStrong, J.r6)
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(notice.orEmpty(), style = JType.small.copy(color = J.text))
        }
    }

    // Confirmations: core first (they expire), then on-device ones.
    val confirms by g.store.confirms.collectAsStateWithLifecycle()
    val local by g.assistant.localConfirm.collectAsStateWithLifecycle()
    val remote = confirms.firstOrNull()
    if (remote != null) {
        key(remote.confirmId) {
            ConfirmSheet(
                title = remote.title,
                detail = remote.detail,
                risk = remote.risk,
                expiresAt = remote.expiresAt,
                approveLabel = "Approve",
                source = remote.toolName.removePrefix("phone_").replace('_', ' ').takeIf { it.isNotBlank() },
                // Over the lock screen an approval waits for the unlock (a deny never does).
                onApprove = { g.assistant.whenUnlocked { scope.launch { runCatching { g.store.respondConfirm(remote.confirmId, true) } } } },
                onDeny = { scope.launch { runCatching { g.store.respondConfirm(remote.confirmId, false) } } },
                approveOnPc = remote.approveOn == "desktop",
                prose = remote.toolName == "computer_task" || remote.toolName == "logins",
                onDismiss = {
                    if (remote.approveOn == "desktop") g.store.hideConfirm(remote.confirmId)
                    else scope.launch { runCatching { g.store.respondConfirm(remote.confirmId, false) } }
                },
            )
        }
    } else if (local != null) {
        val c = local!!
        key(c.id) {
            ConfirmSheet(
                title = c.title,
                detail = c.detail,
                risk = c.risk,
                expiresAt = 0,
                approveLabel = c.approveLabel,
                source = "on phone",
                onApprove = { g.assistant.whenUnlocked { g.assistant.resolveLocalConfirm(true) } },
                onDeny = { g.assistant.resolveLocalConfirm(false) },
            )
        }
    }
}
