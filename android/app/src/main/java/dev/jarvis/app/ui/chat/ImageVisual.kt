package dev.jarvis.app.ui.chat

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * ADDITIVE (1.15) visual kind "image": a picture a tool took (a screenshot of a tab in Argus's Chrome, of the browser
 * agent's page). Inline at the chat's width, its own shape kept; a tap opens it full screen, where it pinches to zoom.
 */
@Composable
internal fun ImageVisualView(v: JsonObject) {
    val b64 = (v["base64"] as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: return
    val alt = (v["alt"] as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: "A picture from your PC"
    val small by produceState<ImageBitmap?>(null, b64) { value = withContext(Dispatchers.Default) { decode(b64, maxSide = 1280) } }
    var full by remember { mutableStateOf(false) }
    val img = small
    if (img == null) {
        // Keeps the room while it decodes (and says so to TalkBack), so the chat doesn't jump.
        Box(Modifier.fillMaxWidth().aspectRatio(16f / 10f).clip(J.r6).background(J.surface).semantics { contentDescription = alt })
        return
    }
    Image(
        img,
        contentDescription = "$alt. Opens full screen",
        contentScale = ContentScale.Fit,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 420.dp)
            .aspectRatio(img.width.toFloat() / img.height.coerceAtLeast(1))
            .clip(J.r6)
            .border(1.dp, J.hairline, J.r6)
            .pressable({ full = true }),
    )
    if (full) FullImage(b64, alt) { full = false }
}

@Composable
private fun FullImage(b64: String, alt: String, onClose: () -> Unit) {
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val big by produceState<ImageBitmap?>(null, b64) { value = withContext(Dispatchers.Default) { decode(b64, maxSide = 4096) } }
        var scale by remember { mutableFloatStateOf(1f) }
        var offset by remember { mutableStateOf(Offset.Zero) }
        val zoom = rememberTransformableState { z, pan, _ ->
            scale = (scale * z).coerceIn(1f, 6f)
            offset = if (scale == 1f) Offset.Zero else offset + pan
        }
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            big?.let {
                Image(
                    it,
                    contentDescription = alt,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(Unit) {
                            detectTapGestures(onDoubleTap = {
                                scale = if (scale > 1f) 1f else 2.5f
                                offset = Offset.Zero
                            })
                        }
                        .transformable(zoom)
                        .graphicsLayer {
                            scaleX = scale
                            scaleY = scale
                            translationX = offset.x
                            translationY = offset.y
                        },
                )
            }
            Text(alt, style = JType.caption.copy(color = Color.White.copy(alpha = 0.75f)), maxLines = 2, modifier = Modifier.align(Alignment.BottomStart).padding(20.dp))
            IconBtn(JIcons.Close, "Close", onClose, Modifier.align(Alignment.TopEnd).statusBarsPadding().padding(8.dp), tint = Color.White)
        }
    }
}

/** Decodes the picture, scaled down by powers of two to at most [maxSide] px (no full-size copy for a thumbnail). */
private fun decode(b64: String, maxSide: Int): ImageBitmap? = runCatching {
    val bytes = Base64.decode(b64, Base64.DEFAULT)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2
    val opts = BitmapFactory.Options().apply {
        inSampleSize = sample
        inPreferredConfig = Bitmap.Config.ARGB_8888
    }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
}.getOrNull()
