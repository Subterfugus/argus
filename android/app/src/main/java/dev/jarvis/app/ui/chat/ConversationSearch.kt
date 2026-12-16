package dev.jarvis.app.ui.chat

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.jarvis.app.assistant.SearchText
import dev.jarvis.app.net.ConversationSearchHit
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType

/** The search line above the chat list. */
@Composable
fun SearchField(query: String, onQuery: (String) -> Unit, modifier: Modifier = Modifier, placeholder: String = "Search chats") {
    val focus = LocalFocusManager.current
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .padding(start = 12.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(JIcons.Search, null, tint = J.textQuiet, modifier = Modifier.size(17.dp))
        Spacer(Modifier.width(10.dp))
        Box(Modifier.weight(1f).padding(vertical = 11.dp)) {
            if (query.isEmpty()) Text(placeholder, style = JType.body.copy(color = J.textQuiet))
            BasicTextField(
                value = query,
                onValueChange = onQuery,
                singleLine = true,
                textStyle = JType.body,
                cursorBrush = SolidColor(J.accent),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
                // The placeholder is drawn beside the field, so TalkBack wouldn't know what the box is for.
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = placeholder },
            )
        }
        if (query.isNotEmpty()) {
            IconBtn(JIcons.Close, "Clear search", { onQuery("") }, tint = J.textQuiet, iconSize = 16.dp)
        }
    }
}

/** Results: chat title, then the matching words in context, highlighted. */
@Composable
fun SearchResults(hits: List<ConversationSearchHit>?, busy: Boolean, failed: Boolean, onOpen: (ConversationSearchHit) -> Unit) {
    when {
        hits == null && busy -> Box(Modifier.fillMaxWidth().padding(top = 48.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(20.dp), color = J.accent, strokeWidth = 1.6.dp)
        }
        failed -> EmptyState("Search didn't work", "Your PC didn't answer. Try again in a moment.")
        hits == null -> Unit
        hits.isEmpty() -> EmptyState("Nothing found", "No chat mentions that.")
        else -> LazyColumn(contentPadding = PaddingValues(bottom = 32.dp), modifier = Modifier.navigationBarsPadding()) {
            items(hits, key = { it.conversation.id }) { h -> SearchHitRow(h, Modifier.animateItem()) { onOpen(h) } }
        }
    }
}

@Composable
private fun SearchHitRow(h: ConversationSearchHit, modifier: Modifier, onOpen: () -> Unit) {
    Column(
        modifier
            .fillMaxWidth()
            .pressable(onOpen)
            .padding(start = PageEdge, end = PageEdge, top = 12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                h.conversation.title.ifBlank { "Untitled" },
                style = JType.body,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(10.dp))
            Text(relative(h.conversation.updatedAt), style = JType.caption)
        }
        h.snippet?.takeIf { it.text.isNotBlank() }?.let { s ->
            Spacer(Modifier.height(4.dp))
            Text(
                highlighted(s.text, SearchText.ranges(s.ranges, s.text.length)),
                style = JType.small,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (h.matches > 1) {
            Spacer(Modifier.height(4.dp))
            Text("${h.matches} matching messages", style = JType.caption)
        }
        Box(Modifier.padding(top = 12.dp).fillMaxWidth().height(1.dp).background(J.hairline))
    }
}

private fun highlighted(text: String, ranges: List<IntRange>): AnnotatedString = buildAnnotatedString {
    append(text)
    for (r in ranges) addStyle(SpanStyle(color = J.accent, fontWeight = FontWeight.SemiBold), r.first, r.last + 1)
}
