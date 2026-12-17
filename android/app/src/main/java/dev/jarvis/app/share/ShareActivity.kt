package dev.jarvis.app.share

import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.ui.draw.shadow
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.MainActivity
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.ui.chat.FileChip
import dev.jarvis.app.ui.chat.formatBytes
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.JarvisTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * "Share to Argus": the Android share sheet target for text, links, images, PDFs and Office
 * files. A compact sheet previews what was shared and asks what to do with it, then sends it as a
 * new conversation (source "phone-share") and opens that conversation so the reply streams in.
 */
class ShareActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        val shared = intent
        setContent {
            val prefs by graph.prefs.prefs.collectAsStateWithLifecycle()
            JarvisTheme(scene = prefs.scene, orb = prefs.orb) {
                ShareSheet(shared, onDismiss = ::finish, onOpenConversation = ::openConversation, onOpenApp = ::openApp)
            }
        }
    }

    private fun openConversation(id: String) {
        startActivity(MainActivity.openConversationIntent(this, id))
        finish()
    }

    private fun openApp() {
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        finish()
    }
}

private sealed interface SendState {
    data object Idle : SendState
    data class Busy(val label: String) : SendState
    /** [canHold]: the PC is out of reach; offer to send it when it's back. */
    data class Failed(val message: String, val canHold: Boolean = false) : SendState
    data class Held(val label: String) : SendState
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShareSheet(intent: Intent, onDismiss: () -> Unit, onOpenConversation: (String) -> Unit, onOpenApp: () -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val cr = ctx.contentResolver
    val conn by g.client.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val content by produceState<SharedContent?>(null, intent) {
        value = withContext(Dispatchers.IO) { runCatching { ShareReader.read(intent, cr, ctx.packageName) }.getOrDefault(SharedContent("", "", emptyList())) }
    }
    val destination = rememberSaveable { g.client.owner.orEmpty() }
    fun stillPaired() = destination == g.client.owner
    val screened = remember(content) { content?.let { ShareRules.screen(it.files) } }
    val files = screened?.first.orEmpty()
    val notes = screened?.second.orEmpty()
    var instruction by rememberSaveable { mutableStateOf("") }
    var state by remember { mutableStateOf<SendState>(SendState.Idle) }
    val busy = state is SendState.Busy || state is SendState.Held
    /** The instruction of the last try, for "Send when PC is back". */
    var lastWhat by remember { mutableStateOf("") }

    suspend fun prepare(text: String): List<dev.jarvis.app.net.AttachmentUpload>? = try {
        withContext(Dispatchers.Default) { ShareReader.uploads(cr, files, text.length) }
    } catch (e: ShareException) {
        state = SendState.Failed(e.message ?: "Couldn't prepare that.")
        null
    } catch (e: OutOfMemoryError) {
        state = SendState.Failed("That's too big to send from the phone.")
        null
    }

    fun hold() {
        val c = content ?: return
        if (busy) return
        scope.launch {
            state = SendState.Busy(if (files.isEmpty()) "Holding…" else "Preparing ${if (files.size == 1) "file" else "${files.size} files"}…")
            val text = ShareRules.messageText(lastWhat, c)
            val uploads = prepare(text) ?: return@launch
            if (!stillPaired()) {
                state = SendState.Failed("The pairing changed. Check the paired PC and share again.")
                return@launch
            }
            g.assistant.holdShare(text, uploads)
            val pc = (g.client.state.value as? ConnState.Offline)?.desktopName?.ifBlank { null } ?: "your PC"
            state = SendState.Held("Sends when $pc is back. The reply comes as a notification.")
            delay(1_800)
            onDismiss()
        }
    }

    fun send(what: String) {
        val c = content ?: return
        if (busy) return
        if (c.text.isBlank() && files.isEmpty()) {
            state = SendState.Failed("There's nothing here Argus can read.")
            return
        }
        lastWhat = what
        scope.launch {
            if (g.client.state.value !is ConnState.Connected) {
                state = SendState.Busy("Connecting to your PC…")
                g.client.reconnectNow()
                val st = withTimeoutOrNull(10_000) {
                    g.client.state.first { it is ConnState.Connected || it is ConnState.Rejected || it == ConnState.Unpaired }
                }
                if (st !is ConnState.Connected) {
                    state = if (st is ConnState.Rejected) {
                        SendState.Failed("This phone needs to pair with your PC again.")
                    } else {
                        SendState.Failed("Your PC is out of reach.", canHold = stillPaired())
                    }
                    return@launch
                }
            }
            state = SendState.Busy(if (files.isEmpty()) "Sending…" else "Preparing ${if (files.size == 1) "file" else "${files.size} files"}…")
            val text = ShareRules.messageText(what, c)
            val uploads = prepare(text) ?: return@launch
            if (!stillPaired()) {
                state = SendState.Failed("The pairing changed. Check the paired PC and share again.")
                return@launch
            }
            state = SendState.Busy("Sending…")
            g.assistant.submitShare(
                text, uploads,
                onAccepted = { id -> onOpenConversation(id) },
                onFailed = { msg -> state = SendState.Failed(msg) },
                onUnreachable = { state = SendState.Failed("Your PC is out of reach.", canHold = stillPaired()) },
            )
        }
    }

    val shown = remember { MutableTransitionState(false).apply { targetState = true } }
    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .fillMaxSize()
                .background(J.bg.copy(alpha = 0.55f))
                .clickable(remember { MutableInteractionSource() }, null) { if (!busy) onDismiss() },
        )
        AnimatedVisibility(
            shown,
            enter = slideInVertically(tween(320, easing = J.ease)) { it / 3 } + fadeIn(tween(240, easing = J.ease)),
            modifier = Modifier.align(Alignment.BottomCenter),
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(10.dp)
                    .shadow(8.dp, J.r6)
                    .clip(J.r6)
                    .background(J.elevated)
                    .border(1.dp, J.hairlineStrong, J.r6)
                    .clickable(remember { MutableInteractionSource() }, null) {}
                    .padding(start = 20.dp, end = 12.dp, top = 12.dp, bottom = 18.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Share to Argus", style = JType.title, modifier = Modifier.weight(1f))
                    IconBtn(JIcons.Close, "Close", onDismiss)
                }
                if (conn == ConnState.Unpaired) {
                    Unpaired(onOpenApp)
                    return@Column
                }
                Column(
                    Modifier.heightIn(max = 300.dp).verticalScroll(rememberScrollState()).padding(end = 8.dp, top = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    val c = content
                    when {
                        c == null -> Box(Modifier.fillMaxWidth().height(56.dp), contentAlignment = Alignment.CenterStart) {
                            CircularProgressIndicator(Modifier.size(18.dp), color = J.accent, strokeWidth = 1.6.dp)
                        }
                        else -> SharedPreview(c, files)
                    }
                    notes.forEach { Text(it, style = JType.caption.copy(color = J.warm)) }
                }
                Spacer(Modifier.height(16.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(end = 8.dp)) {
                    QuickChip("Summarise", JIcons.Sparkle, enabled = !busy) { send(ShareRules.Instructions.SUMMARISE) }
                    QuickChip("Remind me about this tonight", JIcons.Clock, enabled = !busy) { send(ShareRules.Instructions.TONIGHT) }
                    QuickChip("Save for later", JIcons.Bookmark, enabled = !busy) { send(ShareRules.Instructions.SAVE) }
                }
                Spacer(Modifier.height(14.dp))
                InstructionField(instruction, { instruction = it }, enabled = !busy, onSend = { send(instruction) }, modifier = Modifier.padding(end = 8.dp))
                AnimatedContent(
                    state,
                    transitionSpec = { fadeIn(J.med()) togetherWith fadeOut(J.fast()) },
                    label = "state",
                ) { s ->
                    when (s) {
                        SendState.Idle -> Spacer(Modifier.height(0.dp))
                        is SendState.Busy -> Row(Modifier.padding(top = 12.dp, start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(13.dp), color = J.accent, strokeWidth = 1.4.dp)
                            Spacer(Modifier.width(10.dp))
                            Text(s.label, style = JType.small)
                        }
                        is SendState.Failed -> Column(Modifier.padding(top = 12.dp, start = 4.dp, end = 8.dp)) {
                            Text(s.message, style = JType.small.copy(color = J.danger))
                            if (s.canHold) {
                                Spacer(Modifier.height(12.dp))
                                SecondaryButton("Send when PC is back", ::hold, Modifier.fillMaxWidth(), icon = JIcons.Clock)
                            }
                        }
                        is SendState.Held -> Row(Modifier.padding(top = 12.dp, start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            Icon(JIcons.Clock, null, tint = J.accent, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(10.dp))
                            Text(s.label, style = JType.small)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Unpaired(onOpenApp: () -> Unit) {
    Column(Modifier.padding(end = 8.dp, top = 6.dp)) {
        Text("Connect your PC first", style = JType.title)
        Spacer(Modifier.height(6.dp))
        Text("Shared things go to Argus on your PC. Pair this phone in the Argus app, then share again.", style = JType.small)
        Spacer(Modifier.height(18.dp))
        PrimaryButton("Open Argus", onOpenApp, Modifier.fillMaxWidth())
    }
}

@Composable
private fun SharedPreview(c: SharedContent, files: List<SharedFile>) {
    val text = c.text.trim()
    if (text.isNotEmpty()) {
        val link = ShareRules.linkIn(text)
        if (link != null && ShareRules.isLinkShare(text)) {
            Row(
                Modifier.fillMaxWidth().clip(J.r6).border(1.dp, J.hairlineStrong, J.r6).padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(JIcons.Link, null, tint = J.textDim, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    val title = c.subject.trim().ifBlank { text.replace(link, "").trim() }
                    val host = ShareRules.hostOf(link) ?: link
                    // With no title the host is the headline, so the second line shows where in the site it goes.
                    val sub = if (title.isBlank()) link.substringAfter("://").removePrefix("www.").trimEnd('/') else host
                    Text(title.ifBlank { host }, style = JType.body, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Text(sub, style = JType.mono.copy(color = J.textQuiet), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        } else {
            Text(
                text,
                style = JType.small.copy(color = J.text),
                maxLines = 5,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth().clip(J.r6).border(1.dp, J.hairlineStrong, J.r6).padding(14.dp),
            )
        }
    }
    val images = files.filter { it.isImage }
    if (images.isNotEmpty()) {
        LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            items(images, key = { it.uri.toString() }) { ImagePreview(it) }
        }
    }
    files.filterNot { it.isImage }.forEach { f ->
        FileChip(f.name, if (f.size > 0) formatBytes(f.size) else "", modifier = Modifier.fillMaxWidth())
    }
}

@Composable
private fun ImagePreview(f: SharedFile) {
    val cr = LocalContext.current.contentResolver
    val bmp by produceState<ImageBitmap?>(null, f.uri) {
        value = withContext(Dispatchers.IO) { ShareReader.previewBitmap(cr, f.uri)?.asImageBitmap() }
    }
    Box(
        Modifier.size(84.dp).clip(J.r6).border(1.dp, J.hairlineStrong, J.r6).semantics { contentDescription = f.name },
        contentAlignment = Alignment.Center,
    ) {
        val b = bmp
        if (b != null) Image(b, null, contentScale = ContentScale.Crop, modifier = Modifier.size(84.dp))
        else Icon(JIcons.Image, null, tint = J.textQuiet, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun QuickChip(text: String, icon: androidx.compose.ui.graphics.vector.ImageVector, enabled: Boolean, onClick: () -> Unit) {
    // An outlined button, like every other secondary action.
    SecondaryButton(text, onClick, icon = icon, enabled = enabled)
}

@Composable
private fun InstructionField(value: String, onChange: (String) -> Unit, enabled: Boolean, onSend: () -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clip(J.r6)
            .background(J.bg)
            .border(1.dp, J.lineControl, J.r6)
            .padding(start = 16.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).padding(vertical = 14.dp)) {
            if (value.isEmpty()) Text("What should Argus do?", style = JType.body.copy(color = J.textQuiet))
            BasicTextField(
                value = value,
                onValueChange = onChange,
                enabled = enabled,
                textStyle = JType.body,
                cursorBrush = SolidColor(J.accent),
                maxLines = 4,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { onSend() }),
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "What should Argus do?" },
            )
        }
        Box(
            Modifier.minimumInteractiveComponentSize().size(40.dp).clip(J.r6).background(if (enabled) J.accent else androidx.compose.ui.graphics.Color.Transparent).pressable(onSend, enabled = enabled),
            contentAlignment = Alignment.Center,
        ) {
            Icon(JIcons.ArrowUp, "Send", tint = if (enabled) J.onAccent else J.textQuiet, modifier = Modifier.size(20.dp))
        }
    }
}
