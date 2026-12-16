package dev.jarvis.app.ui.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.ui.home.rememberMicAction
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType

/**
 * Settings → Voice → Always listening (1.15): the phone's own always-on, the same switch as holding the sphere on
 * Home. Below it, when the PC's own always-on is on, a quiet line saying so (switched only at the PC).
 */
@Composable
fun AlwaysOnRow() {
    val g = LocalContext.current.graph
    val on by g.assistant.alwaysOn.collectAsStateWithLifecycle()
    val pcOn by g.pc.pcAlwaysOn.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val turnOn = rememberMicAction { g.assistant.setAlwaysOn(true) }
    Column {
        ToggleRow(
            "Always listening",
            "Answers what's meant for it without a tap, only while Argus is on screen. Or hold the sphere on Home.",
            on,
        ) { want -> if (want) turnOn() else g.assistant.setAlwaysOn(false) }
        if (pcOn && conn is ConnState.Connected) {
            Text(
                "${(conn as ConnState.Connected).desktopName.ifBlank { "Your PC" }} is always listening too. Switch that on the PC.",
                style = JType.caption.copy(color = J.textDim),
                modifier = Modifier.padding(bottom = 14.dp),
            )
        }
    }
}
