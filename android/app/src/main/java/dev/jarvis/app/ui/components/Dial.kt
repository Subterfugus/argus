package dev.jarvis.app.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.jarvis.app.ui.theme.J
import kotlin.math.cos
import kotlin.math.sin

/*
 * The desktop's instrument dial (desktop/src/dashboard/Home.tsx Dial + home.css), drawn around the orb:
 * an inner ring, 120 ticks (a major every tenth) whose brightness follows the voice level, a sweeping
 * outer pair of arcs and a slower counter-rotating dashed ring. Geometry is authored in the same
 * 480-unit box as the desktop, so the proportions match exactly.
 */

private const val BOX = 480f
private const val TICKS = 120

/** The ticks as one path, scaled to [side] pixels. */
private fun tickPath(side: Float): Path {
    val u = side / BOX
    val c = side / 2f
    return Path().apply {
        for (i in 0 until TICKS) {
            val a = (i.toFloat() / TICKS) * 2f * Math.PI.toFloat()
            val major = i % 10 == 0
            val r0 = (if (major) 199f else 203f) * u
            val r1 = 211f * u
            val s = sin(a)
            val co = -cos(a)
            moveTo(c + s * r0, c + co * r0)
            lineTo(c + s * r1, c + co * r1)
        }
    }
}

/** Draws the dial for one frame of [d]. [warm] tints it for a pending confirmation, as on the desktop. */
private fun DrawScope.drawDial(d: OrbDriver, ticks: Path, warm: Float) {
    val side = size.minDimension
    val u = side / BOX
    val c = Offset(size.width / 2f, size.height / 2f)
    val color = lerp(d.accentColor, J.warm, warm)
    val a = d.dialAlpha

    // Inner ring and ticks (static layer)
    drawCircle(color.copy(alpha = 0.1f * a), radius = 176f * u, center = c, style = Stroke(width = 1f * u))
    drawPath(ticks, color.copy(alpha = ((d.tickBase + d.tickLevel * (1f - d.tickBase)) * a).coerceIn(0f, 1f)), style = Stroke(width = 1.2f * u, cap = StrokeCap.Round))

    // Sweep: a long arc and a short bright one on r=224 (SVG circles start at 3 o'clock, clockwise).
    val r224 = 224f * u
    val tl224 = Offset(c.x - r224, c.y - r224)
    val s224 = Size(r224 * 2, r224 * 2)
    rotate(d.sweep, c) {
        drawArc(color.copy(alpha = d.arcA * a), 0f, 70f, false, tl224, s224, style = Stroke(1.5f * u, cap = StrokeCap.Round))
        drawArc(color.copy(alpha = 0.4f * a), 176f, 14f, false, tl224, s224, style = Stroke(3f * u, cap = StrokeCap.Round))
    }
    // Counter: four 36° dashes on r=189, turning the other way.
    val r189 = 189f * u
    val tl189 = Offset(c.x - r189, c.y - r189)
    val s189 = Size(r189 * 2, r189 * 2)
    rotate(d.counter, c) {
        for (k in 0 until 4) {
            drawArc(color.copy(alpha = 0.22f * a), k * 90f, 36f, false, tl189, s189, style = Stroke(1f * u, cap = StrokeCap.Round))
        }
    }
}

/**
 * Always-on listening (desktop Home's `.dial__always` and hold ring): one closed hairline ring outside the dial
 * (r 233 of 480) that breathes over 6 s while it's on, and, while the sphere is held, a thin arc drawing round from
 * twelve o'clock as the hold fills (0..1).
 */
private fun DrawScope.drawListenRing(d: OrbDriver, on: Boolean, hold: Float) {
    if (!on && hold <= 0f) return
    val side = size.minDimension
    val u = side / BOX
    val c = Offset(size.width / 2f, size.height / 2f)
    val r = 233f * u
    if (on) {
        val t = (System.nanoTime() / 1_000_000L % 6_000L) / 6_000f
        val breath = 0.5f - 0.5f * cos(t * 2f * Math.PI.toFloat())
        drawCircle(d.accentColor.copy(alpha = (0.22f + 0.28f * breath) * d.dialAlpha), radius = r, center = c, style = Stroke(width = 1f * u.coerceAtLeast(1f)))
    }
    if (hold > 0f) {
        drawArc(
            d.accentColor.copy(alpha = 0.85f),
            -90f, 360f * hold.coerceIn(0f, 1f), false,
            Offset(c.x - r, c.y - r), Size(r * 2, r * 2),
            style = Stroke(1.6f * u.coerceAtLeast(1f), cap = StrokeCap.Round),
        )
    }
}

/**
 * Home's core: the orb inside its dial, one tap target. Both draw from one [OrbDriver], so there is a
 * single frame loop and only the draw layers are invalidated each frame (no recomposition).
 */
@Composable
fun OrbCore(driver: OrbDriver, modifier: Modifier = Modifier, warm: Boolean = false, alwaysOn: Boolean = false, hold: () -> Float = { 0f }) {
    val warmK = if (warm) 1f else 0f
    Box(modifier) {
        Box(
            Modifier.fillMaxSize().drawWithCache {
                val ticks = tickPath(size.minDimension)
                // The path is authored from (0,0); centre it in a non-square box.
                ticks.translate(Offset((size.width - size.minDimension) / 2f, (size.height - size.minDimension) / 2f))
                onDrawBehind {
                    driver.frame
                    drawDial(driver, ticks, warmK)
                    drawListenRing(driver, alwaysOn, hold())
                }
            },
        )
        OrbCanvas(driver, Modifier.fillMaxSize())
    }
}

/** A background haze in the orb's colour (desktop .shell--home .main). */
fun Modifier.orbHaze(color: Color, centerY: Float = 0.3f): Modifier = drawBehind {
    drawRect(Brush.radialGradient(listOf(color.copy(alpha = 0.08f), Color.Transparent), Offset(size.width / 2f, size.height * centerY), size.width * 0.75f))
    drawRect(Brush.radialGradient(listOf(color.copy(alpha = 0.05f), Color.Transparent), Offset(size.width / 2f, size.height * 1.15f), size.width * 0.9f))
}
