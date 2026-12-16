package dev.jarvis.app.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/*
 * ADDITIVE (1.17): the guide, Argus's user manual, mirrored from protocol/src/index.ts (GuideChapter, Guide).
 * The PC serves it with `guide.get {rev?}`; the phone keeps the last copy (GuideCache) to read it offline.
 */

@Serializable
data class GuideChapter(
    val id: String = "",
    val title: String = "",
    /** The heading it's listed under ("Start here"); consecutive chapters with the same group form one group. */
    val group: String = "",
    val summary: String = "",
    val markdown: String = "",
)

@Serializable
data class GuideDoc(val rev: String = "", val chapters: List<GuideChapter> = emptyList())

/** What `guide.get` answered. */
sealed interface GuideAnswer {
    data class Full(val guide: GuideDoc) : GuideAnswer
    /** The `rev` sent is still current: keep the copy on the phone. */
    data class Unchanged(val rev: String) : GuideAnswer
}

/** A chapter's place in the list: chapters under one heading, in arrival order. */
data class GuideGroup(val name: String, val chapters: List<GuideChapter>)

/** One chapter found by a search. [heading] is the `##`/`###` section the words were found under (null: the title, the summary or the opening). */
data class GuideHit(val chapter: GuideChapter, val heading: String?, val snippet: String?)

/** Where a link in a chapter goes. */
sealed interface GuideLink {
    /** `guide:<id>`: that chapter, in this screen. */
    data class Chapter(val id: String) : GuideLink
    /** `settings:<section>`: a Settings page of the PC app, which a phone can't open (shown as plain emphasised text). */
    data class PcSettings(val section: String) : GuideLink
    /** `https:` (or `http:`): the browser. */
    data class Web(val url: String) : GuideLink
    /** Anything else: shown as its text only. */
    data object None : GuideLink
}

object Guide {
    /** An older PC (before 1.17) answers "Unknown method: guide.get". */
    fun isUnknownMethod(e: Throwable): Boolean =
        e is RpcException && e.message.orEmpty().startsWith("Unknown method", ignoreCase = true)

    /**
     * `{rev, chapters}` or `{rev, unchanged: true}`. Chapters with no id or title are dropped, a repeated id keeps the
     * first. Null when the answer can't be read at all.
     */
    fun parseAnswer(el: JsonElement?): GuideAnswer? {
        val o = el as? JsonObject ?: return null
        val rev = (o["rev"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull.orEmpty()
        if ((o["unchanged"] as? JsonPrimitive)?.booleanOrNull == true) return if (rev.isNotBlank()) GuideAnswer.Unchanged(rev) else null
        val list = o["chapters"] as? JsonArray ?: return null
        val seen = HashSet<String>()
        val chapters = list.mapNotNull { item ->
            (item as? JsonObject)?.let { runCatching { WireJson.decodeFromJsonElement(GuideChapter.serializer(), it) }.getOrNull() }
        }.filter { it.id.isNotBlank() && it.title.isNotBlank() && seen.add(it.id) }
        return GuideAnswer.Full(GuideDoc(rev, chapters))
    }

    /** Consecutive chapters with the same group are one group, in the order they arrived. */
    fun groups(chapters: List<GuideChapter>): List<GuideGroup> {
        val out = ArrayList<GuideGroup>()
        for (c in chapters) {
            val last = out.lastOrNull()
            if (last != null && last.name == c.group.trim()) out[out.size - 1] = last.copy(chapters = last.chapters + c)
            else out += GuideGroup(c.group.trim(), listOf(c))
        }
        return out
    }

    /** The chapters before and after [id] in reading order. */
    fun neighbours(chapters: List<GuideChapter>, id: String): Pair<GuideChapter?, GuideChapter?> {
        val i = chapters.indexOfFirst { it.id == id }
        if (i < 0) return null to null
        return chapters.getOrNull(i - 1) to chapters.getOrNull(i + 1)
    }

    fun classify(target: String): GuideLink {
        val t = target.trim()
        val lower = t.lowercase()
        return when {
            lower.startsWith("guide:") -> t.substring(6).substringBefore('#').trim().takeIf { it.isNotEmpty() }?.let { GuideLink.Chapter(it) } ?: GuideLink.None
            lower.startsWith("settings:") -> GuideLink.PcSettings(t.substring(9).trim())
            lower.startsWith("https://") || lower.startsWith("http://") -> if (t.length > lower.indexOf("//") + 2) GuideLink.Web(t) else GuideLink.None
            else -> GuideLink.None
        }
    }

    // ── Search ──

    private val LINK = Regex("\\[([^\\]]+)]\\([^)]*\\)")
    private val MARKS = Regex("[*_`]+")
    private val LINE_MARK = Regex("^\\s*(#{1,6}\\s+|>\\s?|[-*•+]\\s+|\\d+[.)]\\s+)")
    private val HEADING = Regex("^(#{2,3})\\s+(.*)$")
    private val SPACES = Regex("\\s+")

    /** A line of Markdown as plain words. */
    fun plain(line: String): String =
        line.replace(LINE_MARK, "").replace(LINK, "$1").replace(MARKS, "").replace(SPACES, " ").trim()

    /** The words of a query, lowercased; nothing worth searching for gives an empty list. */
    fun words(query: String): List<String> =
        query.lowercase().split(Regex("[^\\p{L}\\p{N}']+")).map { it.trim('\'') }.filter { it.isNotEmpty() }.distinct()

    /** [level]: 2 or 3 for a `##`/`###` section, 0 for the text before the first heading. */
    private data class Section(val heading: String?, val text: String, val level: Int = 0) {
        val all get() = "${heading.orEmpty()} $text"
    }

    private fun sections(md: String): List<Section> {
        val out = ArrayList<Section>()
        var heading: String? = null
        var level = 0
        val buf = StringBuilder()
        var inCode = false
        fun flush() {
            out += Section(heading, buf.toString().trim(), level)
            buf.clear()
        }
        for (raw in md.replace("\r\n", "\n").split('\n')) {
            if (raw.trimStart().startsWith("```")) {
                inCode = !inCode
                continue
            }
            val m = if (inCode) null else HEADING.find(raw.trim())
            if (m != null) {
                flush()
                heading = plain(m.groupValues[2])
                level = m.groupValues[1].length
            } else {
                val p = if (inCode) raw.trim() else plain(raw)
                if (p.isNotEmpty()) buf.append(p).append(' ')
            }
        }
        flush()
        return out
    }

    /** Where [word] starts a word in [lower] ("hold" finds "holds", "phere" doesn't find "sphere"); -1 if nowhere. */
    private fun wordAt(lower: String, word: String): Int {
        var i = lower.indexOf(word)
        while (i >= 0) {
            if (i == 0 || !lower[i - 1].isLetterOrDigit()) return i
            i = lower.indexOf(word, i + 1)
        }
        return -1
    }

    /** Each `##` section with the `###` ones under it, as one. */
    private fun withSubsections(secs: List<Section>): List<Section> {
        val out = ArrayList<Section>()
        for (s in secs) {
            val last = out.lastOrNull()
            if (s.level == 3 && last != null && last.level == 2) out[out.size - 1] = last.copy(text = "${last.text} ${s.heading.orEmpty().let { h -> if (h.isEmpty() || !h.last().isLetterOrDigit()) h else "$h:" }} ${s.text}")
            else out += s
        }
        return out
    }

    private fun hasAll(text: String, words: List<String>): Boolean {
        val l = text.lowercase()
        return words.all { wordAt(l, it) >= 0 }
    }

    private fun hasAny(text: String, words: List<String>): Boolean {
        val l = text.lowercase()
        return words.any { wordAt(l, it) >= 0 }
    }

    /** Up to [max] characters of [text] around the first of [words]. */
    fun snippet(text: String, words: List<String>, max: Int = 120): String? {
        val l = text.lowercase()
        val at = words.map { wordAt(l, it) }.filter { it >= 0 }.minOrNull() ?: return null
        var start = (at - max / 3).coerceAtLeast(0)
        if (start > 0) text.lastIndexOf(' ', start).takeIf { it >= 0 && at - it < max / 2 }?.let { start = it + 1 }
        var end = (start + max).coerceAtMost(text.length)
        if (end < text.length) text.lastIndexOf(' ', end).takeIf { it > at }?.let { end = it }
        return (if (start > 0) "…" else "") + text.substring(start, end).trim() + (if (end < text.length) "…" else "")
    }

    /**
     * Chapters whose title, summary or body hold every word of [query] (each at the start of a word): title matches first, then summary, then body,
     * each in reading order. A body match names the section heading the words are under (the first section that
     * holds them all, else the one where the first word appears).
     */
    fun search(chapters: List<GuideChapter>, query: String): List<GuideHit> {
        val w = words(query)
        if (w.isEmpty()) return emptyList()
        val ranked = chapters.mapNotNull { c ->
            val secs = sections(c.markdown)
            val all = "${c.title} ${c.summary} ${secs.joinToString(" ") { it.all }}"
            if (!hasAll(all, w)) return@mapNotNull null
            when {
                hasAll(c.title, w) -> 0 to GuideHit(c, null, null)
                hasAll(c.summary, w) -> 1 to GuideHit(c, null, null)
                else -> {
                    val sec = secs.firstOrNull { hasAll(it.all, w) }
                        ?: withSubsections(secs).firstOrNull { hasAll(it.all, w) }
                        ?: secs.firstOrNull { hasAny(it.all, w) }
                    2 to GuideHit(c, sec?.heading, sec?.let { snippet(it.text, w) ?: it.heading })
                }
            }
        }
        return ranked.sortedBy { it.first }.map { it.second }
    }
}
