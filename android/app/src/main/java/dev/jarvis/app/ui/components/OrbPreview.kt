package dev.jarvis.app.ui.components

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import dev.jarvis.app.net.DeviceUpdate
import dev.jarvis.app.net.Risk
import dev.jarvis.app.ui.home.UpdateCard
import dev.jarvis.app.update.UpdateOffer
import dev.jarvis.app.update.UpdatePhase
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.OrbPalettes
import kotlin.math.abs
import kotlin.math.sin

/**
 * Verification aid, reachable only in `verify` builds over adb (the desktop has OrbGallery for the same
 * job): the Home core in one state and colour, with a synthetic voice level, so every state can be
 * checked on a device without using the microphone or speaking; or (confirm, danger, update) the cards the PC
 * triggers, with sample content and no-op actions. Tap or Back closes it.
 */
@Composable
fun OrbPreview(state: String, paletteId: String?, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    // The cards that only appear when the PC asks for something, with sample content. Every action just closes.
    when (state) {
        "confirm", "danger" -> {
            Box(Modifier.fillMaxSize().background(J.void))
            ConfirmSheet(
                title = if (state == "danger") "Delete 3 files from Downloads?" else "Text Sam “On my way”?",
                detail = if (state == "danger") "report-final.pdf\nreport-final (1).pdf\nscan_0042.jpg" else "To: Sam\nOn my way",
                risk = if (state == "danger") Risk.DANGEROUS else Risk.RISKY,
                expiresAt = System.currentTimeMillis() + 45_000,
                approveLabel = if (state == "danger") "Delete" else "Send",
                onApprove = onClose,
                onDeny = onClose,
                source = "from your PC",
            )
            return
        }
        "update" -> {
            Column(Modifier.fillMaxSize().background(J.void).statusBarsPadding().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                val u = DeviceUpdate(version = "1.5.0", versionCode = 7, size = 18_200_000, sha256 = "", path = "", from = "Home-PC")
                UpdateCard(UpdateOffer(u), onUpdate = onClose, onNotNow = onClose)
                UpdateCard(UpdateOffer(u, UpdatePhase.Downloading(62)), onUpdate = onClose, onNotNow = onClose)
                UpdateCard(UpdateOffer(u, UpdatePhase.Failed("The download was interrupted.")), onUpdate = onClose, onNotNow = onClose)
            }
            return
        }
    }
    val phase = when (state) {
        "listening" -> Phase.LISTENING
        "thinking" -> Phase.THINKING
        "speaking" -> Phase.SPEAKING
        else -> Phase.IDLE
    }
    val fakeLevel by produceState(0f, phase) {
        if (phase != Phase.LISTENING && phase != Phase.SPEAKING) return@produceState
        while (true) withFrameMillis { t -> value = (0.35f + 0.45f * abs(sin(t / 260f)) * abs(sin(t / 900f))).coerceIn(0f, 1f) }
    }
    val driver = rememberOrbDriver(
        phase, fakeLevel,
        dimmed = state == "offline",
        warm = state == "warm",
        paletteOverride = paletteId?.let { OrbPalettes.of(it) },
    )
    Column(
        Modifier.fillMaxSize().background(J.void).orbHaze(J.accent).clickable(onClick = onClose).statusBarsPadding(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        OrbCore(driver, Modifier.size(360.dp), warm = state == "warm")
        Spacer(Modifier.height(16.dp))
        Text("$state · ${paletteId ?: "settings"}", style = JType.label)
    }
}

/**
 * Verification aid, `verify` builds only: `--es visualsB64 <base64 of a ToolCallView JSON array>` renders those
 * tool calls' visuals exactly as a chat does (decoded by the app's own wire format), so widgets a real core
 * produced (a briefing's weather, timeline, table, card) can be checked on a device without pairing it to that
 * core. Back closes it.
 */
@Composable
fun VisualsPreview(b64: String, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    val calls = remember(b64) {
        runCatching {
            val json = String(android.util.Base64.decode(b64, android.util.Base64.DEFAULT), Charsets.UTF_8)
            dev.jarvis.app.net.WireJson.decodeFromString(kotlinx.serialization.builtins.ListSerializer(dev.jarvis.app.net.ToolCallView.serializer()), json)
        }.getOrElse { android.util.Log.w("VisualsPreview", "unreadable visuals", it); emptyList() }
    }
    Column(
        Modifier.fillMaxSize().background(J.void).statusBarsPadding().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("${calls.size} tool calls", style = JType.label)
        dev.jarvis.app.ui.chat.VisualsBlock(calls)
    }
}
