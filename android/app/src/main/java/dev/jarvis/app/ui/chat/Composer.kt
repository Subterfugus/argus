package dev.jarvis.app.ui.chat

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import dev.jarvis.app.graph
import dev.jarvis.app.share.ShareException
import dev.jarvis.app.share.ShareReader
import dev.jarvis.app.share.ShareRules
import dev.jarvis.app.share.SharedFile
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Files and photos picked in the composer (the paperclip). They go with the next message, read and limited the same
 * way as the share sheet's (ShareReader / ShareRules). A photo taken here lives in cache/camera until it's sent.
 */
class ComposerFiles internal constructor(
    val files: SnapshotStateList<SharedFile>,
    private val pickLauncher: () -> Unit,
    private val cameraLauncher: () -> Unit,
    /** Where photos taken here are kept until sent (cache/camera). */
    private val cameraDir: File,
) {
    val isEmpty: Boolean get() = files.isEmpty()

    fun pick() = pickLauncher()
    fun takePhoto() = cameraLauncher()

    fun remove(f: SharedFile) {
        files.remove(f)
        forget(f)
    }

    /** Sends [text] with the files (or just the text), then clears them. */
    suspend fun send(ctx: Context, text: String) {
        val g = ctx.graph
        if (files.isEmpty()) return g.assistant.submit(text, voice = false)
        val destination = g.client.owner
        val picked = files.toList()
        val uploads = try {
            withContext(Dispatchers.Default) { ShareReader.uploads(ctx.contentResolver, picked, text.length) }
        } catch (e: ShareException) {
            g.assistant.notice(e.message ?: "Couldn't attach that.")
            return
        } catch (e: OutOfMemoryError) {
            g.assistant.notice("That's too big to send from the phone.")
            return
        }
        if (destination == null || destination != g.client.owner) {
            g.assistant.notice("Check the paired PC before sending files.")
            return
        }
        files.clear()
        picked.forEach(::forget)
        g.assistant.submitWithFiles(text, uploads)
    }

    private fun forget(f: SharedFile) {
        if (f.uri.authority?.endsWith(".files") == true) runCatching { File(cameraDir, f.uri.lastPathSegment ?: return).delete() }
    }
}

@Composable
fun rememberComposerFiles(): ComposerFiles {
    val ctx = LocalContext.current
    val files = remember { mutableStateListOf<SharedFile>() }
    val shot = remember { arrayOfNulls<Uri>(1) }

    fun add(found: List<SharedFile>) {
        val (ok, problems) = ShareRules.screen(files + found)
        files.clear()
        files.addAll(ok)
        problems.firstOrNull()?.let { ctx.graph.assistant.notice(it) }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) add(uris.map { describe(ctx, it) })
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = shot[0]
        if (ok && uri != null) add(listOf(SharedFile(uri, "Photo.jpg", "image/jpeg", -1)))
    }
    fun openCamera() {
        val dir = File(ctx.cacheDir, "camera").apply { mkdirs() }
        val file = File(dir, "photo-${System.currentTimeMillis()}.jpg")
        val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".files", file)
        shot[0] = uri
        runCatching { camera.launch(uri) }.onFailure { ctx.graph.assistant.notice("No camera app is available.") }
    }
    // The app declares CAMERA (for pairing QR codes), so the camera app can only be asked once it is granted.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) openCamera() else ctx.graph.assistant.notice("Argus needs camera access to take a photo.")
    }
    return remember {
        ComposerFiles(
            files,
            pickLauncher = { runCatching { picker.launch(PICK_TYPES) } },
            cameraLauncher = {
                if (ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) openCamera()
                else permission.launch(Manifest.permission.CAMERA)
            },
            cameraDir = File(ctx.cacheDir, "camera"),
        )
    }
}

/** What the picker offers: what Argus can read (the share sheet's types). */
internal val PICK_TYPES = arrayOf(
    "image/*", "text/*", "application/pdf",
    "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
)

internal fun describe(ctx: Context, uri: Uri): SharedFile {
    var name = "File"
    var size = -1L
    runCatching {
        ctx.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getString(0)?.takeIf { it.isNotBlank() }?.let { name = it }
                if (!c.isNull(1)) size = c.getLong(1)
            }
        }
    }
    val mime = ShareRules.resolveMime(runCatching { ctx.contentResolver.getType(uri) }.getOrNull(), name)
    return SharedFile(uri, name, mime, size)
}

/** The picked files above the composer: a name each and a cross to take it off. Quiet, one line. */
@Composable
fun AttachedFiles(state: ComposerFiles, modifier: Modifier = Modifier) {
    if (state.files.isEmpty()) return
    Row(modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        for (f in state.files.toList()) {
            Row(
                Modifier.clip(J.r6).border(1.dp, J.lineControl, J.r6).padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(if (f.isImage) JIcons.Image else JIcons.File, null, tint = J.textQuiet, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(6.dp))
                Text(f.name, style = JType.caption.copy(color = J.text), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
                Icon(
                    JIcons.Close, "Remove ${f.name}", tint = J.textFaint,
                    modifier = Modifier.padding(start = 2.dp).size(28.dp).clip(J.r6).pressable({ state.remove(f) }).padding(7.dp),
                )
            }
        }
    }
}
