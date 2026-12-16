package dev.jarvis.app.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test

class MarkdownParserTest {
    @Test
    fun callTranscriptIsOneQuoteWithALinePerTurn() {
        val md = "**Call with Mom (12 s):** Done.\n\n**Transcript**\n\n> Mom: Hello?\\\n> Argus: Hi Mom.\\\n> Mom: Bye!"
        val quotes = MarkdownParser.parse(md).filterIsInstance<MdBlock.Quote>()
        assertEquals(listOf(MdBlock.Quote("Mom: Hello?\nArgus: Hi Mom.\nMom: Bye!")), quotes)
    }

    @Test
    fun olderTranscriptsWithEmptyQuoteLinesHaveNoEmptyQuotes() {
        val quotes = MarkdownParser.parse("> Mom: Hello?\n>\n> Argus: Hi Mom.\n>\n> Mom: Bye!").filterIsInstance<MdBlock.Quote>()
        assertEquals(listOf(MdBlock.Quote("Mom: Hello?\nArgus: Hi Mom.\nMom: Bye!")), quotes)
    }

    @Test
    fun aWrappedQuoteStaysOneParagraphAndTextAfterItIsNotQuoted() {
        val blocks = MarkdownParser.parse("> one\n> two\n\nafter")
        assertEquals(listOf(MdBlock.Quote("one two"), MdBlock.Paragraph("after")), blocks)
    }
}
