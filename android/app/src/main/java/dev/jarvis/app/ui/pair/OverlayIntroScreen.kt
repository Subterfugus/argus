package dev.jarvis.app.ui.pair

import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.heading
import dev.jarvis.app.ui.components.Hairline
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import dev.jarvis.app.tools.Launcher
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.sceneBackdrop
import kotlinx.coroutines.delay

/** True when Argus still can't open apps from the background (no overlay grant, not the assistant). */
fun needsOverlayPermission(ctx: Context): Boolean = !Settings.canDrawOverlays(ctx) && !Launcher.isAssistant(ctx)

fun openOverlaySettings(ctx: Context) {
    val specific = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
        ctx.startActivity(specific)
    } catch (_: ActivityNotFoundException) {
        runCatching { ctx.startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }
}

/**
 * Shown once, right after pairing: asks for "Display over other apps", which lets Argus open
 * apps, alarms and calls while it's closed without being the default assistant.
 */
@Composable
fun OverlayIntroScreen(onDone: () -> Unit) {
    val ctx = LocalContext.current
    var granted by remember { mutableStateOf(!needsOverlayPermission(ctx)) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { granted = !needsOverlayPermission(ctx) }
    LaunchedEffect(granted) {
        if (granted) {
            delay(1_100)
            onDone()
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(J.bg)
            .sceneBackdrop()
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(horizontal = 20.dp),
    ) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).widthIn(max = 520.dp),
            verticalArrangement = Arrangement.Center,
        ) {
            Spacer(Modifier.height(48.dp))
            AnimatedContent(granted, transitionSpec = { fadeIn(J.med()) togetherWith fadeOut(J.fast()) }, label = "state") { ok ->
                Text(if (ok) "Allowed" else "One more thing", style = JType.label.copy(color = if (ok) J.success else J.textQuiet))
            }
            Spacer(Modifier.height(8.dp))
            Text(
                if (granted) "You're all set" else "Let Argus open apps for you",
                style = JType.page,
                modifier = Modifier.semantics { heading() },
            )
            Spacer(Modifier.height(12.dp))
            Text(
                "So Argus can open apps, set alarms and start calls for you while it's closed.",
                style = JType.body.copy(color = J.textDim),
            )
            Spacer(Modifier.height(28.dp))
            Column(Modifier.fillMaxWidth()) {
                Step(1, "Tap Allow to open the setting.")
                Step(2, "Turn on “Allow display over other apps” for Argus.")
                Step(3, "Come back here. Google stays your default assistant.")
            }
            Spacer(Modifier.height(24.dp))
        }
        Column(Modifier.fillMaxWidth().widthIn(max = 520.dp).padding(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            PrimaryButton(if (granted) "Done" else "Allow", { if (granted) onDone() else openOverlaySettings(ctx) }, Modifier.fillMaxWidth())
            if (!granted) SecondaryButton("Skip for now", onDone, Modifier.fillMaxWidth(), color = J.textDim)
        }
    }
}

@Composable
private fun Step(n: Int, text: String) {
    Hairline()
    Row(Modifier.fillMaxWidth().padding(vertical = 14.dp), verticalAlignment = Alignment.Top) {
        Text("$n", style = JType.mono.copy(color = J.textQuiet), modifier = Modifier.width(24.dp))
        Text(text, style = JType.body)
    }
}
