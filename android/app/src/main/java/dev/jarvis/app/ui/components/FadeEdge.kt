package dev.jarvis.app.ui.components

import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Content scrolled past an edge fades out there instead of stopping at a hard cut (Home's column under its top row,
 * the weather's hours at the right). [top] / [bottom] / [start] / [end]: whether that edge has content beyond it
 * right now.
 */
fun Modifier.fadeEdges(top: Boolean = false, bottom: Boolean = false, start: Boolean = false, end: Boolean = false, length: Dp = 24.dp): Modifier =
    if (!top && !bottom && !start && !end) this
    else this
        .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
        .drawWithContent {
            drawContent()
            val l = length.toPx().coerceAtMost(minOf(size.width, size.height) / 2)
            if (top) {
                drawRect(
                    Brush.verticalGradient(0f to Color.Transparent, 1f to Color.Black, startY = 0f, endY = l),
                    size = Size(size.width, l),
                    blendMode = BlendMode.DstIn,
                )
            }
            if (bottom) {
                drawRect(
                    Brush.verticalGradient(0f to Color.Black, 1f to Color.Transparent, startY = size.height - l, endY = size.height),
                    topLeft = Offset(0f, size.height - l),
                    size = Size(size.width, l),
                    blendMode = BlendMode.DstIn,
                )
            }
            if (start) {
                drawRect(
                    Brush.horizontalGradient(0f to Color.Transparent, 1f to Color.Black, startX = 0f, endX = l),
                    size = Size(l, size.height),
                    blendMode = BlendMode.DstIn,
                )
            }
            if (end) {
                drawRect(
                    Brush.horizontalGradient(0f to Color.Black, 1f to Color.Transparent, startX = size.width - l, endX = size.width),
                    topLeft = Offset(size.width - l, 0f),
                    size = Size(l, size.height),
                    blendMode = BlendMode.DstIn,
                )
            }
        }
