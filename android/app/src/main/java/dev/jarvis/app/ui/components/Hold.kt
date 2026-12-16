package dev.jarvis.app.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationVector1D
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** How long the sphere is held to switch always-on listening (the desktop's 0.7 s). */
const val HOLD_MS = 700

/** A press let go after this long was an unfinished hold, not a tap, so it does nothing. */
private const val TAP_MAX_MS = 300L

/** The hold's progress (0..1), read while drawing the ring round the sphere. */
class HoldState internal constructor(internal val progress: Animatable<Float, AnimationVector1D>) {
    val value: Float get() = progress.value
}

@Composable
fun rememberHoldState(): HoldState = remember { HoldState(Animatable(0f)) }

/**
 * The sphere's gesture, as on the desktop: a tap does what a tap always did; held [HOLD_MS] it calls [onHeld] the
 * moment the ring closes (letting go then does nothing). A short press is a tap; letting go part way through a
 * hold, or sliding off the sphere, does nothing.
 */
@Composable
fun Modifier.tapOrHold(state: HoldState, tapLabel: String, holdLabel: String, onTap: () -> Unit, onHeld: () -> Unit): Modifier {
    val scope = rememberCoroutineScope()
    val tap = rememberUpdatedState(onTap)
    val held = rememberUpdatedState(onHeld)
    return this
        .semantics {
            role = Role.Button
            onClick(tapLabel) { tap.value(); true }
            onLongClick(holdLabel) { held.value(); true }
        }
        .pointerInput(state) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                var fired = false
                val fill: Job = scope.launch {
                    state.progress.snapTo(0f)
                    state.progress.animateTo(1f, tween(HOLD_MS, easing = LinearEasing))
                    fired = true
                    held.value()
                    state.progress.animateTo(0f, tween(260))
                }
                val up = waitForUpOrCancellation()
                if (!fired) {
                    fill.cancel()
                    scope.launch { state.progress.animateTo(0f, tween(160)) }
                    if (up != null && up.uptimeMillis - down.uptimeMillis < TAP_MAX_MS) {
                        up.consume()
                        tap.value()
                    }
                }
            }
        }
}
