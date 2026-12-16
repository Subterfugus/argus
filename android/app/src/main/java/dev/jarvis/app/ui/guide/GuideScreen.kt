package dev.jarvis.app.ui.guide

import dev.jarvis.app.ui.components.fadeEdges
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.guide.GuideState
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.Guide
import dev.jarvis.app.net.GuideChapter
import dev.jarvis.app.net.GuideHit
import dev.jarvis.app.ui.chat.EmptyState
import dev.jarvis.app.ui.chat.Page
import dev.jarvis.app.ui.chat.PageEdge
import dev.jarvis.app.ui.chat.PageHead
import dev.jarvis.app.ui.chat.SavedCopyLine
import dev.jarvis.app.ui.chat.SearchField
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.Markdown
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType

/** Reading text is kept to a comfortable measure on a wide screen (a tablet, landscape). */
private val Measure = 640.dp

/**
 * The guide (Argus's user manual, served by the PC): chapters under their group headings, a search over title,
 * summary and text. The copy saved on the phone shows at once; the PC is then asked whether it has a newer one.
 */
@Composable
fun GuideScreen(onBack: () -> Unit, onOpen: (String) -> Unit) {
    val g = LocalContext.current.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val state by g.guide.state.collectAsStateWithLifecycle()
    val online = conn is ConnState.Connected
    var asked by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()

    LaunchedEffect(online) {
        if (online && (!asked || !g.guide.state.value.fromPc)) {
            asked = true
            g.guide.refresh()
        } else {
            g.guide.restore()
        }
    }

    Page {
        PageHead("Guide", onBack)
        when {
            state.tooOld -> Quiet("The guide needs a newer Argus on your PC.")
            state.chapters.isEmpty() -> when {
                !online -> Quiet("The guide loads when your phone next reaches your PC.")
                state.failed -> Quiet("Your PC didn't send the guide. Try again in a moment.")
                else -> Box(Modifier.fillMaxWidth().padding(top = 64.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(22.dp), color = J.accent, strokeWidth = 1.6.dp)
                }
            }
            else -> GuideList(state, online, query, { query = it }, listState, onOpen)
        }
    }
}

@Composable
private fun GuideList(
    state: GuideState,
    online: Boolean,
    query: String,
    onQuery: (String) -> Unit,
    listState: androidx.compose.foundation.lazy.LazyListState,
    onOpen: (String) -> Unit,
) {
    val groups = remember(state.chapters) { Guide.groups(state.chapters) }
    val hits = remember(state.chapters, query) { if (Guide.words(query).isEmpty()) null else Guide.search(state.chapters, query) }
    SearchField(query, onQuery, Modifier.padding(start = PageEdge, end = PageEdge, bottom = 8.dp), placeholder = "Search the guide")
    LazyColumn(state = listState, contentPadding = PaddingValues(bottom = 40.dp), modifier = Modifier.fillMaxSize().fadeEdges(top = listState.canScrollBackward).navigationBarsPadding()) {
        if (!online && state.savedAt > 0) {
            item(key = "saved") { SavedCopyLine(state.savedAt, Modifier.padding(horizontal = PageEdge, vertical = 6.dp)) }
        }
        if (hits != null) {
            if (hits.isEmpty()) {
                item(key = "none") { Text("Nothing in the guide matches that.", style = JType.small, modifier = Modifier.padding(horizontal = PageEdge, vertical = 18.dp)) }
            } else {
                item(key = "hits-gap") { Spacer(Modifier.padding(top = 8.dp)) }
                items(hits, key = { "hit:" + it.chapter.id }) { h -> HitRow(h) { onOpen(h.chapter.id) } }
                item(key = "hits-end") { Hairline(Modifier.padding(start = PageEdge)) }
            }
        } else {
            groups.forEachIndexed { gi, group ->
                if (group.name.isNotBlank()) {
                    item(key = "group:$gi") {
                        Text(
                            group.name,
                            style = JType.label,
                            modifier = Modifier.fillMaxWidth().padding(start = PageEdge, end = PageEdge, top = if (gi == 0) 12.dp else 28.dp, bottom = 8.dp).semantics { heading() },
                        )
                    }
                }
                items(group.chapters, key = { "ch:" + it.id }) { c -> ChapterRow(c.title, c.summary) { onOpen(c.id) } }
                item(key = "group-end:$gi") { Hairline(Modifier.padding(start = PageEdge)) }
            }
        }
    }
}

/** A chapter in the list: the serif title, the one line under it. A hairline above each, inset to the page edge. */
@Composable
private fun ChapterRow(title: String, summary: String, extra: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    Column(Modifier.fillMaxWidth()) {
        Hairline(Modifier.padding(start = PageEdge))
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).pressable(onClick).padding(start = PageEdge, end = PageEdge, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f).widthIn(max = Measure)) {
                Text(title, style = JType.section)
                if (summary.isNotBlank()) Text(summary, style = JType.small, modifier = Modifier.padding(top = 2.dp))
                extra?.invoke()
            }
            Spacer(Modifier.width(8.dp))
            Icon(JIcons.ChevronRight, null, tint = J.textQuiet, modifier = Modifier.size(18.dp))
        }
    }
}

/** A search result: the chapter, and where in it the words are (its section heading and the words around them). */
@Composable
private fun HitRow(h: GuideHit, onClick: () -> Unit) {
    val inBody = h.snippet != null || h.heading != null
    ChapterRow(h.chapter.title, if (inBody) "" else h.chapter.summary, extra = if (!inBody) null else {
        {
            h.heading?.let { Text("Under “$it”", style = JType.label.copy(color = J.textDim), modifier = Modifier.padding(top = 4.dp)) }
            h.snippet?.takeIf { it != h.heading }?.let {
                Text(it, style = JType.small, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 2.dp))
            }
        }
    }, onClick = onClick)
}

@Composable
private fun Quiet(text: String) {
    Text(text, style = JType.small, modifier = Modifier.fillMaxWidth().padding(horizontal = PageEdge, vertical = 8.dp))
}

/**
 * One chapter as a reading page. [onOpen] opens another chapter on top (a `guide:` link; back comes here again),
 * [onStep] the previous or next one in its place (back goes to the list).
 */
@Composable
fun GuideChapterScreen(id: String, onBack: () -> Unit, onOpen: (String) -> Unit, onStep: (String) -> Unit) {
    val g = LocalContext.current.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val state by g.guide.state.collectAsStateWithLifecycle()
    val online = conn is ConnState.Connected
    LaunchedEffect(online) {
        if (online && !g.guide.state.value.fromPc) g.guide.refresh() else g.guide.restore()
    }
    val chapter = state.chapters.firstOrNull { it.id == id }
    Page {
        if (chapter == null) {
            PageHead("Guide", onBack)
            if (state.chapters.isNotEmpty()) EmptyState("Not in this guide", "That chapter isn't in the guide your PC sent.")
        } else {
        val (prev, next) = remember(state.chapters, id) { Guide.neighbours(state.chapters, id) }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 40.dp)) {
            PageHead(chapter.title, onBack)
            if (!online && state.savedAt > 0) SavedCopyLine(state.savedAt, Modifier.padding(start = PageEdge, end = PageEdge, bottom = 12.dp))
            Markdown(
                chapter.markdown,
                Modifier.padding(horizontal = PageEdge).widthIn(max = Measure),
                onChapter = { target -> if (target != id) onOpen(target) },
                reading = true,
            )
            if (prev != null || next != null) {
                Spacer(Modifier.padding(top = 32.dp))
                prev?.let { StepRow("Previous", it, forward = false) { onStep(it.id) } }
                next?.let { StepRow("Next", it, forward = true) { onStep(it.id) } }
                Hairline(Modifier.padding(start = PageEdge))
            }
        }
        }
    }
}

@Composable
private fun StepRow(label: String, c: GuideChapter, forward: Boolean, onClick: () -> Unit) {
    Hairline(Modifier.padding(start = PageEdge))
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).pressable(onClick).padding(start = PageEdge, end = PageEdge, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = JType.label)
            Text(c.title, style = JType.body.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (forward) {
            Spacer(Modifier.width(8.dp))
            Icon(JIcons.ChevronRight, null, tint = J.textQuiet, modifier = Modifier.size(18.dp))
        }
    }
}
