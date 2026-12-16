package dev.jarvis.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jarvis.app.net.Guide
import dev.jarvis.app.net.GuideLink
import dev.jarvis.app.ui.theme.Mono
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType

/** Lightweight markdown for assistant replies: paragraphs, headings, lists, quotes, code, inline styles, links. */
sealed interface MdBlock {
    data class Paragraph(val text: String) : MdBlock
    data class Heading(val level: Int, val text: String) : MdBlock
    data class ListItem(val marker: String, val text: String, val indent: Int) : MdBlock
    data class Quote(val text: String) : MdBlock
    data class Code(val lang: String, val code: String) : MdBlock
}

object MarkdownParser {
    private val HEADING = Regex("^(#{1,6})\\s+(.*)$")
    private val BULLET = Regex("^(\\s*)([-*•+])\\s+(.*)$")
    private val NUMBERED = Regex("^(\\s*)(\\d+[.)])\\s+(.*)$")

    fun parse(src: String): List<MdBlock> {
        val out = ArrayList<MdBlock>()
        val lines = src.replace("\r\n", "\n").split('\n')
        val para = StringBuilder()
        fun flushPara() {
            if (para.isNotBlank()) out += MdBlock.Paragraph(para.toString().trim())
            para.clear()
        }
        var i = 0
        var afterBlank = true
        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trimStart()
            val last = out.lastOrNull()
            when {
                trimmed.startsWith("```") -> {
                    flushPara()
                    val lang = trimmed.removePrefix("```").trim()
                    val code = StringBuilder()
                    i++
                    while (i < lines.size && !lines[i].trimStart().startsWith("```")) {
                        if (code.isNotEmpty()) code.append('\n')
                        code.append(lines[i])
                        i++
                    }
                    out += MdBlock.Code(lang, code.toString())
                }
                trimmed.isEmpty() -> flushPara()
                HEADING.matches(trimmed) -> {
                    flushPara()
                    val m = HEADING.find(trimmed)!!
                    out += MdBlock.Heading(m.groupValues[1].length, m.groupValues[2])
                }
                BULLET.matches(line) -> {
                    flushPara()
                    val m = BULLET.find(line)!!
                    out += MdBlock.ListItem("•", m.groupValues[3], m.groupValues[1].length / 2)
                }
                NUMBERED.matches(line) -> {
                    flushPara()
                    val m = NUMBERED.find(line)!!
                    out += MdBlock.ListItem(m.groupValues[2], m.groupValues[3], m.groupValues[1].length / 2)
                }
                trimmed.startsWith(">") -> {
                    flushPara()
                    // Consecutive ">" lines are one quote (a call transcript is one quote, a line per turn).
                    val q = StringBuilder()
                    var hardBreak = false
                    while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                        val raw = lines[i].trimStart().removePrefix(">")
                        val part = raw.trim()
                        when {
                            part.isEmpty() -> if (q.isNotEmpty()) hardBreak = true // ">" alone: a break, not an empty quote
                            q.isEmpty() -> q.append(part)
                            else -> q.append(if (hardBreak) '\n' else ' ').append(part)
                        }
                        if (part.isNotEmpty()) {
                            // "line\\" or two trailing spaces: a hard line break (CommonMark).
                            hardBreak = part.endsWith("\\") || raw.endsWith("  ")
                            if (part.endsWith("\\")) q.setLength(q.length - 1)
                        }
                        i++
                    }
                    i--
                    val text = q.toString().trim()
                    if (text.isNotEmpty()) out += MdBlock.Quote(text)
                }
                // A wrapped list item: the next line, with no blank line between, carries on the item.
                para.isEmpty() && !afterBlank && last is MdBlock.ListItem -> out[out.size - 1] = last.copy(text = last.text + " " + line.trim())
                else -> {
                    if (para.isNotEmpty()) para.append(' ')
                    para.append(line.trim())
                }
            }
            afterBlank = trimmed.isEmpty()
            i++
        }
        flushPara()
        return out
    }

    private val INLINE = Regex(
        "`([^`]+)`" +
            "|\\[([^\\]]+)]\\(([^)\\s]+)\\)" +
            "|\\*\\*(.+?)\\*\\*" +
            "|__(.+?)__" +
            "|(?<![\\w*])\\*(?![\\s*])(.+?)(?<!\\s)\\*(?![\\w*])" +
            "|(?<![\\w_])_(?![\\s_])(.+?)(?<!\\s)_(?![\\w_])",
    )

    /**
     * [onChapter]: where a `guide:<id>` link goes (the Guide screen); without it the link is its text only.
     * `settings:<section>` (a PC Settings page, which a phone can't open) is shown as emphasised text, `http(s):`
     * links open in the browser, anything else is its text.
     */
    fun inline(s: String, onChapter: ((String) -> Unit)? = null): AnnotatedString = buildAnnotatedString { appendInline(s, onChapter) }

    private fun AnnotatedString.Builder.appendInline(s: String, onChapter: ((String) -> Unit)?) {
        var i = 0
        for (m in INLINE.findAll(s)) {
            append(s.substring(i, m.range.first))
            val g = m.groups
            when {
                g[1] != null -> withStyle(SpanStyle(fontFamily = Mono, fontSize = 15.sp, background = J.surface2, color = J.text)) {
                    append(" ${g[1]!!.value} ")
                }
                g[2] != null -> {
                    val label = g[2]!!.value
                    val linkStyle = TextLinkStyles(SpanStyle(color = J.accent, textDecoration = TextDecoration.Underline))
                    when (val link = Guide.classify(g[3]!!.value)) {
                        is GuideLink.Web -> withLink(LinkAnnotation.Url(link.url, linkStyle)) { appendInline(label, onChapter) }
                        is GuideLink.Chapter -> if (onChapter != null) {
                            withLink(LinkAnnotation.Clickable("guide:" + link.id, linkStyle) { onChapter(link.id) }) { appendInline(label, onChapter) }
                        } else appendInline(label, onChapter)
                        is GuideLink.PcSettings -> withStyle(SpanStyle(fontStyle = FontStyle.Italic, color = J.text)) { appendInline(label, onChapter) }
                        GuideLink.None -> appendInline(label, onChapter)
                    }
                }
                g[4] != null || g[5] != null -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { appendInline((g[4] ?: g[5])!!.value, onChapter) }
                g[6] != null || g[7] != null -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { appendInline((g[6] ?: g[7])!!.value, onChapter) }
            }
            i = m.range.last + 1
        }
        append(s.substring(i))
    }
}

/**
 * [onChapter]: opens a `guide:<id>` link (the Guide screen; elsewhere such links are plain text). [reading]: the
 * Guide's long-form setting: more room between blocks, `##` headings larger and set well apart.
 */
@Composable
fun Markdown(
    text: String,
    modifier: Modifier = Modifier,
    style: TextStyle = JType.reply,
    selectable: Boolean = true,
    onChapter: ((String) -> Unit)? = null,
    reading: Boolean = false,
) {
    val blocks = remember(text) { MarkdownParser.parse(text) }
    val chapter = rememberUpdatedState(onChapter)
    val open: ((String) -> Unit)? = if (onChapter != null) remember { { id: String -> chapter.value?.invoke(id); Unit } } else null
    if (selectable) {
        SelectionContainer(modifier) { MarkdownBlocks(blocks, style, open, reading) }
    } else {
        Box(modifier) { MarkdownBlocks(blocks, style, open, reading) }
    }
}

@Composable
private fun MarkdownBlocks(blocks: List<MdBlock>, style: TextStyle, open: ((String) -> Unit)?, reading: Boolean) {
    @Composable
    fun inl(t: String) = remember(t, open) { MarkdownParser.inline(t, open) }
    run {
        Column(verticalArrangement = Arrangement.spacedBy(if (reading) 16.dp else 10.dp)) {
            blocks.forEachIndexed { i, b ->
                when (b) {
                    is MdBlock.Paragraph -> Text(inl(b.text), style = style)
                    is MdBlock.Heading -> Text(
                        inl(b.text),
                        style = when {
                            reading && b.level <= 2 -> JType.title.copy(fontSize = 22.sp, lineHeight = 28.sp)
                            b.level <= 2 -> JType.section.copy(fontSize = 20.sp, lineHeight = 26.sp)
                            else -> JType.section
                        },
                        modifier = Modifier
                            .padding(top = if (!reading || i == 0) 4.dp else if (b.level <= 2) 22.dp else 8.dp)
                            .semantics { heading() },
                    )
                    is MdBlock.ListItem -> Row(Modifier.padding(start = (b.indent * (if (reading) 24 else 16)).dp)) {
                        Text(b.marker, style = style.copy(color = J.textFaint), modifier = Modifier.width(if (b.marker == "•") 16.dp else 24.dp))
                        Text(inl(b.text), style = style)
                    }
                    is MdBlock.Quote -> Row(Modifier.height(IntrinsicSize.Min)) {
                        Box(Modifier.width(2.dp).fillMaxHeight().background(J.hairlineStrong))
                        Text(
                            inl(b.text),
                            style = style.copy(color = J.textDim),
                            modifier = Modifier.padding(start = 12.dp),
                        )
                    }
                    is MdBlock.Code -> Box(
                        Modifier
                            .fillMaxWidth()
                            .background(J.surface2, J.r6)
                            .border(1.dp, J.hairline, J.r6)
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                    ) {
                        Text(b.code, style = JType.mono.copy(color = J.text, fontSize = 13.sp))
                    }
                }
            }
        }
    }
}
