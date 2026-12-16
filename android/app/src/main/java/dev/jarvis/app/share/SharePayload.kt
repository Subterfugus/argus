package dev.jarvis.app.share

import android.content.ContentResolver
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.ImageDecoder
import android.graphics.Paint
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.MimeTypeMap
import dev.jarvis.app.net.AttachmentUpload
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.math.max
import kotlin.math.roundToInt

/** What the share rules need to know about a file. [size] is -1 when unknown. */
interface FileMeta {
    val name: String
    val mime: String
    val size: Long
    val isImage: Boolean get() = mime.startsWith("image/")
}

/** One file someone shared to Argus. */
data class SharedFile(val uri: Uri, override val name: String, override val mime: String, override val size: Long) : FileMeta

/** What arrived from the share sheet. */
data class SharedContent(
    val text: String,
    val subject: String,
    val files: List<SharedFile>,
) {
    val isEmpty: Boolean get() = text.isBlank() && files.isEmpty()
}

/** Pure rules for the share sheet: what we accept, limits, and the message text. */
object ShareRules {
    const val MAX_FILES = 5
    const val MAX_FILE_BYTES = 20L * 1024 * 1024

    /**
     * The phone ↔ PC socket carries one message of at most 16 MiB (OkHttp's send queue and the
     * PC's remote listener), and files travel as base64 inside it. Keep the whole message under this.
     */
    const val MAX_ENCODED_TOTAL = 15L * 1024 * 1024

    const val IMAGE_MAX_SIDE = 1568
    const val THUMB_MAX_SIDE = 320

    /**
     * Only content:// URIs from other apps. The share target is exported, so another app could hand us
     * file:///data/data/<us>/… or one of our own providers: we can read those, the sender can't, and
     * they would go to the PC (and the model) as an attachment.
     */
    fun isShareableUri(scheme: String?, authority: String?, ownPackage: String): Boolean {
        if (!scheme.equals("content", ignoreCase = true)) return false
        val a = authority?.lowercase() ?: return false
        val own = ownPackage.lowercase()
        return a != own && !a.startsWith("$own.") && !a.split(';').any { it == own || it.startsWith("$own.") }
    }

    object Instructions {
        const val SUMMARISE = "Summarise this."
        const val TONIGHT = "Remind me about this tonight."
        const val SAVE = "Save this for later: remember it in your memory so I can ask you about it again."
    }

    private val OFFICE = setOf(
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/csv",
        "application/rtf",
    )

    private val BY_EXTENSION = mapOf(
        "pdf" to "application/pdf",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "csv" to "text/csv",
        "txt" to "text/plain",
        "md" to "text/markdown",
        "json" to "application/json",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "png" to "image/png",
        "webp" to "image/webp",
        "heic" to "image/heic",
        "gif" to "image/gif",
    )

    /** A usable mime type: the provider's, or one guessed from the name when it's vague. */
    fun resolveMime(given: String?, name: String): String {
        val g = given?.lowercase()?.trim().orEmpty()
        if (g.isNotEmpty() && g != "application/octet-stream" && g != "*/*" && !g.endsWith("/*")) return g
        val ext = name.substringAfterLast('.', "").lowercase()
        return BY_EXTENSION[ext] ?: g.ifEmpty { "application/octet-stream" }
    }

    fun isSupported(mime: String): Boolean =
        mime.startsWith("image/") || mime.startsWith("text/") || mime in OFFICE || mime == "application/json"

    /** First http(s) link in [text], if any. */
    fun linkIn(text: String): String? = Regex("https?://[^\\s<>\"]+").find(text)?.value?.trimEnd('.', ',', ')', ']', '!', '?')

    /** Host of [url] without "www.", for the preview ("nytimes.com"). */
    fun hostOf(url: String): String? = Regex("^https?://([^/:?#]+)", RegexOption.IGNORE_CASE).find(url)
        ?.groupValues?.get(1)?.lowercase()?.removePrefix("www.")

    /** True when the shared text is essentially just a link (maybe with a short title around it). */
    fun isLinkShare(text: String): Boolean {
        val link = linkIn(text) ?: return false
        return text.replace(link, "").trim().length <= 120
    }

    /** The shared words as they go to Argus: the page title on its own line above a bare link. */
    fun sharedBlock(text: String, subject: String): String {
        val t = text.trim()
        val s = subject.trim()
        if (t.isEmpty()) return ""
        val link = linkIn(t)
        return if (link != null && t == link && s.isNotEmpty() && s != link) "$s\n$link" else t
    }

    /** chat.send text: the instruction, then what was shared. */
    fun messageText(instruction: String, content: SharedContent): String =
        listOf(instruction.trim(), sharedBlock(content.text, content.subject)).filter { it.isNotEmpty() }.joinToString("\n\n")

    /** Files that will be sent, and friendly sentences about any that won't. */
    fun <T : FileMeta> screen(files: List<T>): Pair<List<T>, List<String>> {
        val problems = mutableListOf<String>()
        val ok = mutableListOf<T>()
        var leftOut = 0
        for (f in files) {
            when {
                !isSupported(f.mime) -> problems += "Argus can't read ${f.name} yet."
                !f.isImage && f.size > MAX_FILE_BYTES -> problems += "${f.name} is over 20 MB."
                ok.size >= MAX_FILES -> leftOut++
                else -> ok += f
            }
        }
        if (leftOut > 0) problems += "Argus takes $MAX_FILES files at a time, so ${if (leftOut == 1) "1 was" else "$leftOut were"} left out."
        return ok to problems
    }

    /** Base64 length of [bytes] raw bytes. */
    fun encodedSize(bytes: Long): Long = (bytes + 2) / 3 * 4
}

/** Thrown with a sentence the share sheet can show as-is. */
class ShareException(message: String) : Exception(message)

/** Reads the share intent and turns files into uploads. Android-only; keep it off the main thread. */
object ShareReader {
    fun read(intent: Intent, cr: ContentResolver, ownPackage: String): SharedContent {
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty()
        val uris = buildList {
            when (intent.action) {
                Intent.ACTION_SEND -> intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)?.let(::add)
                Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)?.let(::addAll)
            }
            val clip = intent.clipData
            if (isEmpty() && clip != null) for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(::add)
        }.distinct().filter { ShareRules.isShareableUri(it.scheme, it.authority, ownPackage) }
        val files = uris.map { describe(it, cr, intent.type) }
        // Some apps share a text file as a stream with the same words in EXTRA_TEXT; keep both.
        return SharedContent(text = text, subject = subject, files = files)
    }

    private fun describe(uri: Uri, cr: ContentResolver, intentType: String?): SharedFile {
        var name: String? = null
        var size = -1L
        runCatching {
            cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val si = c.getColumnIndex(OpenableColumns.SIZE)
                    if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
                    if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
                }
            }
        }
        val typed = runCatching { cr.getType(uri) }.getOrNull() ?: intentType
        val fallbackName = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "Shared file"
        val n = name?.takeIf { it.isNotBlank() } ?: fallbackName
        val mime = ShareRules.resolveMime(typed, n)
        val finalName = if (!n.contains('.')) {
            MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { "$n.$it" } ?: n
        } else n
        return SharedFile(uri, finalName, mime, size)
    }

    /** Small preview bitmap for the sheet. */
    fun previewBitmap(cr: ContentResolver, uri: Uri, maxSide: Int = 240): Bitmap? = runCatching {
        decodeScaled(cr, uri, maxSide)
    }.getOrNull()

    /** Builds the uploads, enforcing size limits with friendly errors. */
    fun uploads(cr: ContentResolver, files: List<SharedFile>, textChars: Int): List<AttachmentUpload> {
        var total = textChars.toLong() * 2 + 4_096
        return files.map { f ->
            val up = if (f.isImage) image(cr, f) else document(cr, f)
            total += up.dataBase64.length + (up.thumb?.length ?: 0) + up.name.length + 64
            if (total > ShareRules.MAX_ENCODED_TOTAL) {
                throw ShareException(
                    if (files.size == 1) "${f.name} is too big to send from the phone. Files up to about 11 MB work."
                    else "These files are too big to send together. Try fewer, or up to about 11 MB in total.",
                )
            }
            up
        }
    }

    private fun image(cr: ContentResolver, f: SharedFile): AttachmentUpload {
        val full = try {
            decodeScaled(cr, f.uri, ShareRules.IMAGE_MAX_SIDE)
        } catch (e: IOException) {
            throw ShareException("Couldn't open ${f.name}.")
        } catch (e: Exception) {
            throw ShareException("${f.name} isn't an image Argus can read.")
        }
        val opaque = flattenOnWhite(full)
        val jpeg = compress(opaque, 85)
        val thumbBmp = scaleDown(opaque, ShareRules.THUMB_MAX_SIDE)
        val thumb = "data:image/jpeg;base64," + Base64.encodeToString(compress(thumbBmp, 70), Base64.NO_WRAP)
        val base = f.name.substringBeforeLast('.', f.name)
        return AttachmentUpload(
            name = "$base.jpg",
            mime = "image/jpeg",
            dataBase64 = Base64.encodeToString(jpeg, Base64.NO_WRAP),
            thumb = thumb,
        )
    }

    private fun document(cr: ContentResolver, f: SharedFile): AttachmentUpload {
        val bytes = try {
            cr.openInputStream(f.uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(64 * 1024)
                var read = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    read += n
                    if (read > ShareRules.MAX_FILE_BYTES) throw ShareException("${f.name} is over 20 MB.")
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            } ?: throw ShareException("Couldn't open ${f.name}.")
        } catch (e: ShareException) {
            throw e
        } catch (e: Exception) {
            throw ShareException("Couldn't open ${f.name}.")
        }
        if (bytes.isEmpty()) throw ShareException("${f.name} is empty.")
        return AttachmentUpload(name = f.name, mime = f.mime, dataBase64 = Base64.encodeToString(bytes, Base64.NO_WRAP))
    }

    /** Decodes with EXIF rotation applied, at most [maxSide] px on the long side. */
    private fun decodeScaled(cr: ContentResolver, uri: Uri, maxSide: Int): Bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(cr, uri)) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val w = info.size.width
            val h = info.size.height
            val scale = maxSide.toFloat() / max(w, h)
            if (scale < 1f) decoder.setTargetSize((w * scale).roundToInt().coerceAtLeast(1), (h * scale).roundToInt().coerceAtLeast(1))
        }

    private fun scaleDown(b: Bitmap, maxSide: Int): Bitmap {
        val scale = maxSide.toFloat() / max(b.width, b.height)
        if (scale >= 1f) return b
        return Bitmap.createScaledBitmap(b, (b.width * scale).roundToInt().coerceAtLeast(1), (b.height * scale).roundToInt().coerceAtLeast(1), true)
    }

    /** JPEG has no transparency: put see-through images (stickers, logos) on white, not black. */
    private fun flattenOnWhite(b: Bitmap): Bitmap {
        if (!b.hasAlpha()) return b
        val out = Bitmap.createBitmap(b.width, b.height, Bitmap.Config.ARGB_8888)
        Canvas(out).apply {
            drawColor(android.graphics.Color.WHITE)
            drawBitmap(b, 0f, 0f, Paint(Paint.FILTER_BITMAP_FLAG))
        }
        return out
    }

    private fun compress(b: Bitmap, quality: Int): ByteArray =
        ByteArrayOutputStream().also { b.compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()
}
