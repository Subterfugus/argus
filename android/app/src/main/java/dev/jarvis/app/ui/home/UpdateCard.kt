package dev.jarvis.app.ui.home

import dev.jarvis.app.ui.components.SecondaryButton
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.progressBarRangeInfo
import dev.jarvis.app.ui.components.Card
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.update.UpdateLogic
import dev.jarvis.app.update.UpdateOffer

/** "Argus 1.3.3 is ready" on Home, animating in and out as the offer comes and goes. */
@Composable
fun UpdateCardSlot(offer: UpdateOffer?, onUpdate: () -> Unit, onNotNow: () -> Unit, modifier: Modifier = Modifier) {
    // Keep the last offer so the exit animation still has something to draw.
    var shown by remember { mutableStateOf(offer) }
    if (offer != null) shown = offer
    AnimatedVisibility(
        offer != null,
        modifier = modifier,
        enter = fadeIn(J.slow()) + expandVertically(J.slow()),
        exit = fadeOut(J.fast()) + shrinkVertically(J.med()),
    ) {
        shown?.let { UpdateCard(it, onUpdate, onNotNow) }
    }
}

@Composable
fun UpdateCard(offer: UpdateOffer, onUpdate: () -> Unit, onNotNow: () -> Unit, modifier: Modifier = Modifier) {
    val c = UpdateLogic.card(offer)
    Card(modifier) {
        Column(Modifier.padding(vertical = 14.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                Icon(if (c.isError) JIcons.Alert else JIcons.Download, null, tint = if (c.isError) J.danger else J.textDim, modifier = Modifier.padding(top = 3.dp).size(16.dp))
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(c.title, style = JType.body.copy(fontWeight = androidx.compose.ui.text.font.FontWeight.Medium, color = if (c.isError) J.danger else J.text))
                    Text(
                        c.body,
                        style = JType.small,
                        modifier = Modifier
                            .padding(top = 2.dp)
                            .semantics { if (c.isError) liveRegion = LiveRegionMode.Polite },
                    )
                }
                if (c.working && c.progress == null) {
                    Spacer(Modifier.width(10.dp))
                    CircularProgressIndicator(Modifier.size(16.dp), color = J.accent, strokeWidth = 1.6.dp, trackColor = J.hairline)
                }
            }
            c.progress?.let { p ->
                val animated by animateFloatAsState(p, J.med(), label = "update-progress")
                // Download progress: a plain line that fills.
                Box(
                    Modifier
                        .padding(top = 14.dp)
                        .fillMaxWidth()
                        .height(2.dp)
                        .background(J.hairline)
                        .semantics { progressBarRangeInfo = ProgressBarRangeInfo(p, 0f..1f) },
                ) { Box(Modifier.fillMaxWidth(animated.coerceIn(0f, 1f)).height(2.dp).background(J.accent)) }
            }
            c.action?.let { action ->
                Row(Modifier.padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                    PrimaryButton(action, onUpdate)
                    if (c.showNotNow) {
                        Spacer(Modifier.width(10.dp))
                        SecondaryButton("Not now", onNotNow)
                    }
                }
            }
        }
    }
}
