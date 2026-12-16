package dev.jarvis.app.net

import dev.jarvis.app.guide.GuideCache
import dev.jarvis.app.ui.components.MarkdownParser
import dev.jarvis.app.ui.components.MdBlock
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GuideTest {
    private fun ch(id: String, group: String, title: String = id.replaceFirstChar { it.uppercase() }, summary: String = "", md: String = "") =
        GuideChapter(id, title, group, summary, md)

    private val chapters = listOf(
        ch("welcome", "Start here", "Welcome", "What Argus is and how to use this guide.", "Argus lives on your PC.\n\n## The pieces\n\n- **The phone app.** See [On your phone](guide:phone)."),
        ch("setup", "Start here", "First-time setup", "Accounts to connect once.", "## Email\n\nConnect an account in [Email](settings:mail)."),
        ch("talking", "Every day", "Talking to Argus", "Voice, the wake word and typing.", "Say the wake word.\n\n## Always listening\n\nHold the sphere to keep it listening.\n\n### On the phone\n\nHold the sphere on Home."),
        ch("calls", "Every day", "Phone calls", "Calls Argus makes and takes.", "## Calls to you\n\nArgus can ring you for a reminder."),
        ch("approvals", "Start here", "When Argus asks first", "Cards and approvals.", "A card asks before anything risky."),
    )

    // ── The two answers ──

    @Test
    fun parsesAWholeGuide() {
        val el = WireJson.parseToJsonElement(
            """{"rev":"abc123","chapters":[{"id":"welcome","title":"Welcome","group":"Start here","summary":"Hi.","markdown":"# x","extra":1},
               {"id":"","title":"No id"},{"id":"welcome","title":"Again"},{"id":"calls","title":"Calls","group":"Every day"}]}""",
        )
        val a = Guide.parseAnswer(el) as GuideAnswer.Full
        assertEquals("abc123", a.guide.rev)
        assertEquals(listOf("welcome", "calls"), a.guide.chapters.map { it.id })
        assertEquals("Welcome", a.guide.chapters[0].title)
        assertEquals("", a.guide.chapters[1].summary)
    }

    @Test
    fun parsesUnchangedAndRejectsWhatItCantRead() {
        assertEquals(GuideAnswer.Unchanged("abc"), Guide.parseAnswer(WireJson.parseToJsonElement("""{"rev":"abc","unchanged":true}""")))
        assertNull(Guide.parseAnswer(WireJson.parseToJsonElement("""{"unchanged":true}""")))
        assertNull(Guide.parseAnswer(WireJson.parseToJsonElement("""{"rev":"abc"}""")))
        assertNull(Guide.parseAnswer(WireJson.parseToJsonElement("""[1,2]""")))
        assertNull(Guide.parseAnswer(null))
        assertTrue(Guide.parseAnswer(WireJson.parseToJsonElement("""{"rev":"r","unchanged":false,"chapters":[]}""")) is GuideAnswer.Full)
    }

    @Test
    fun anOlderPcsUnknownMethodIsTooOld() {
        assertTrue(Guide.isUnknownMethod(RpcException("Unknown method: guide.get")))
        assertTrue(Guide.isUnknownMethod(RpcException("unknown method guide.get")))
        assertFalse(Guide.isUnknownMethod(RpcException("Timed out")))
        assertFalse(Guide.isUnknownMethod(NotConnectedException()))
    }

    // ── Groups and order ──

    @Test
    fun consecutiveChaptersWithTheSameGroupAreOneGroupInArrivalOrder() {
        val groups = Guide.groups(chapters)
        assertEquals(listOf("Start here", "Every day", "Start here"), groups.map { it.name })
        assertEquals(listOf("welcome", "setup"), groups[0].chapters.map { it.id })
        assertEquals(listOf("talking", "calls"), groups[1].chapters.map { it.id })
        assertEquals(listOf("approvals"), groups[2].chapters.map { it.id })
        assertTrue(Guide.groups(emptyList()).isEmpty())
    }

    @Test
    fun neighboursFollowReadingOrder() {
        assertEquals(null to chapters[1], Guide.neighbours(chapters, "welcome"))
        assertEquals(chapters[1] to chapters[3], Guide.neighbours(chapters, "talking"))
        assertEquals(chapters[3] to null, Guide.neighbours(chapters, "approvals"))
        assertEquals(null to null, Guide.neighbours(chapters, "nope"))
    }

    // ── Search ──

    @Test
    fun searchRanksTitleThenSummaryThenBodyAndNamesTheHeading() {
        val hits = Guide.search(chapters, "calls")
        assertEquals("calls", hits.first().chapter.id) // title
        assertNull(hits.first().heading)

        val body = Guide.search(chapters, "hold sphere")
        assertEquals(listOf("talking"), body.map { it.chapter.id })
        assertEquals("Always listening", body[0].heading)
        assertTrue(body[0].snippet!!.contains("Hold the sphere"))

        // Words in a ### section name that section.
        val deep = Guide.search(chapters, "sphere home")
        assertEquals("On the phone", deep.single().heading)

        // Words split between a ## section and a ### under it name the ## one.
        val split = Guide.search(chapters, "always home").single()
        assertEquals("Always listening", split.heading)
        assertTrue(split.snippet!!.contains("On the phone: Hold the sphere on Home"))

        // Before any heading: no heading, just the words.
        val intro = Guide.search(chapters, "wake word")
        assertEquals("talking", intro.first().chapter.id)
        assertNull(Guide.search(chapters, "lives").single().heading)

        // A summary match.
        assertEquals(listOf("setup"), Guide.search(chapters, "connect once").map { it.chapter.id })
    }

    @Test
    fun searchNeedsEveryWordIgnoresCaseAndMarkup() {
        assertTrue(Guide.search(chapters, "sphere calls").isEmpty())
        // Words match where a word starts: "hold" finds "Hold", "phere" doesn't find "sphere".
        assertEquals(listOf("talking"), Guide.search(chapters, "hol sphe").map { it.chapter.id })
        assertTrue(Guide.search(chapters, "phere").isEmpty())
        assertEquals(listOf("welcome"), Guide.search(chapters, "PHONE APP").map { it.chapter.id })
        // Link targets aren't searched, their words are.
        assertTrue(Guide.search(chapters, "guide:phone").none { it.chapter.id == "welcome" && it.heading == null && it.snippet == null })
        assertEquals("The pieces", Guide.search(chapters, "on your phone").single().heading)
        assertTrue(Guide.search(chapters, "  ").isEmpty())
        assertTrue(Guide.search(chapters, "?!").isEmpty())
    }

    @Test
    fun plainDropsMarkdown() {
        assertEquals("The phone app. See On your phone.", Guide.plain("- **The phone app.** See [On your phone](guide:phone)."))
        assertEquals("Heading", Guide.plain("## Heading"))
        assertEquals("quoted code", Guide.plain("> quoted `code`"))
        assertEquals("step one", Guide.plain("1. step one"))
    }

    @Test
    fun snippetCutsAroundTheFirstWord() {
        val text = (1..40).joinToString(" ") { "word$it" } + " target " + (1..40).joinToString(" ") { "tail$it" }
        val s = Guide.snippet(text, listOf("target"))!!
        assertTrue(s.startsWith("…") && s.endsWith("…") && s.contains("target"))
        assertTrue(s.length <= 124)
        assertNull(Guide.snippet("nothing here", listOf("absent")))
    }

    // ── Links ──

    @Test
    fun classifiesTheThreeLinkKinds() {
        assertEquals(GuideLink.Chapter("phone"), Guide.classify("guide:phone"))
        assertEquals(GuideLink.Chapter("calls"), Guide.classify("guide:calls#calling-in"))
        assertEquals(GuideLink.None, Guide.classify("guide:"))
        assertEquals(GuideLink.PcSettings("calls"), Guide.classify("settings:calls"))
        assertEquals(GuideLink.Web("https://example.com/a"), Guide.classify("https://example.com/a"))
        assertEquals(GuideLink.Web("http://example.com"), Guide.classify("http://example.com"))
        assertEquals(GuideLink.None, Guide.classify("https://"))
        assertEquals(GuideLink.None, Guide.classify("javascript:alert(1)"))
        assertEquals(GuideLink.None, Guide.classify("file:///sdcard/x"))
    }

    @Test
    fun markdownShowsLinkTextAndOnlyWebAndChapterLinksAreLinks() {
        val withChapters = MarkdownParser.inline("See [Calls](guide:calls), [Calls for me](settings:calls) and [the site](https://example.com).") {}
        assertEquals("See Calls, Calls for me and the site.", withChapters.text)
        val links = withChapters.getLinkAnnotations(0, withChapters.length).map { it.item }
        assertEquals(2, links.size)
        // Without a chapter handler (chat replies) a guide: link is its text only.
        val chat = MarkdownParser.inline("See [Calls](guide:calls) and [x](javascript:void).")
        assertEquals("See Calls and x.", chat.text)
        assertTrue(chat.getLinkAnnotations(0, chat.length).isEmpty())
    }

    @Test
    fun markdownKeepsAWrappedListItemAndNestedLists() {
        val blocks = MarkdownParser.parse("1. First step\n   carries on here.\n   - a nested point\n2. Second\n\nAfter.")
        assertEquals(
            listOf(
                MdBlock.ListItem("1.", "First step carries on here.", 0),
                MdBlock.ListItem("•", "a nested point", 1),
                MdBlock.ListItem("2.", "Second", 0),
                MdBlock.Paragraph("After."),
            ),
            blocks,
        )
    }

    // ── The copy on the phone ──

    @Test
    fun cacheRoundTripIsPerPairing() {
        val dir = Files.createTempDirectory("guide-cache").toFile()
        try {
            var owner: String? = "fp-1"
            val cache = GuideCache(dir) { owner }
            assertNull(cache.load())
            val doc = GuideDoc("rev-1", chapters)
            cache.save(doc, now = 1234)
            val back = cache.load()!!
            assertEquals(doc, back.guide)
            assertEquals(1234L, back.savedAt)
            assertTrue(dir.resolve(GuideCache.FILE).isFile)

            owner = "fp-2" // paired to another PC: not that one's guide
            assertNull(cache.load())
            owner = null // unpaired
            assertNull(cache.load())

            owner = "fp-1"
            dir.resolve(GuideCache.FILE).writeText("{ not json")
            assertNull(cache.load())

            cache.save(doc, now = 1)
            cache.clear()
            assertFalse(dir.resolve(GuideCache.FILE).exists())

            owner = null
            cache.save(doc, now = 1) // nothing saved without a pairing
            assertFalse(dir.resolve(GuideCache.FILE).exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
