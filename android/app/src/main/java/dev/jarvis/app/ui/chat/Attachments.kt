package dev.jarvis.app.ui.chat

import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.jarvis.app.net.Attachment
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** "data:image/jpeg;base64,…" → bitmap, or null. */
fun decodeDataUrl(url: String?): ImageBitmap? {
    if (url.isNullOrBlank()) return null
    val b64 = url.substringAfter("base64,", "").ifBlank { return null }
    return runCatching {
        val bytes = Base64.decode(b64, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    }.getOrNull()
}

/** 1536 → "1.5 KB", 2_400_000 → "2.3 MB". */
fun formatBytes(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "%.0f KB".format(bytes / 1024.0)
    else -> "%.1f MB".format(bytes / (1024.0 * 1024.0))
}

/** Thumbnails and file chips shown above a user message, right-aligned. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AttachmentStrip(items: List<Attachment>, modifier: Modifier = Modifier) {
    if (items.isEmpty()) return
    val (images, files) = items.partition { it.kind == "image" && !it.thumb.isNullOrBlank() }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (images.isNotEmpty()) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                images.forEach { ImageThumb(it, if (images.size == 1) 168 else 104) }
            }
        }
        files.forEach { FileChip(it.name, fileDetail(it), it.kind == "image") }
    }
}

private fun fileDetail(a: Attachment): String = buildList {
    if (a.bytes > 0) add(formatBytes(a.bytes))
    if (a.kind != "image" && a.chars == 0) add("no text found")
}.joinToString(" · ")

// Reuse original-resolution thumbnails while scrolling. Include both encoded
// and decoded bytes in the bound. No disk copy or full-size images.
private val thumbnails = object : LruCache<String, ImageBitmap>(4 * 1024 * 1024) {
    override fun sizeOf(key: String, value: ImageBitmap) = key.length * 2 + value.width * value.height * 4
}

@Composable
private fun ImageThumb(a: Attachment, sizeDp: Int) {
    val key = a.thumb ?: return
    val bitmap by produceState(thumbnails.get(key), key) {
        value = thumbnails.get(key) ?: withContext(Dispatchers.Default) {
            decodeDataUrl(key)?.also { thumbnails.put(key, it) }
        }
    }
    Box(
        Modifier
            .size(sizeDp.dp)
            .clip(J.r6)
            .background(J.surface2)
            .border(1.dp, J.hairlineStrong, J.r6)
            .semantics { contentDescription = a.name.ifBlank { "Image" } },
        contentAlignment = Alignment.Center,
    ) {
        val b = bitmap
        if (b != null) Image(b, null, contentScale = ContentScale.Crop, modifier = Modifier.size(sizeDp.dp))
        else Icon(JIcons.Image, null, tint = J.textFaint, modifier = Modifier.size(20.dp))
    }
}

/** A file as a compact chip: icon, name, detail. Shared by the chat and the share sheet. */
@Composable
fun FileChip(name: String, detail: String, isImage: Boolean = false, modifier: Modifier = Modifier) {
    Row(
        modifier
            .heightIn(min = 44.dp)
            .clip(J.r6)
            .background(J.surface2)
            .border(1.dp, J.hairlineStrong, J.r6)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(if (isImage) JIcons.Image else JIcons.File, null, tint = J.textDim, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(10.dp))
        Column {
            Text(name.ifBlank { "File" }, style = JType.small.copy(color = J.text), maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.widthIn(max = 220.dp))
            if (detail.isNotBlank()) {
                Spacer(Modifier.height(1.dp))
                Text(detail, style = JType.caption)
            }
        }
    }
}
