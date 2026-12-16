package dev.jarvis.app.assistant

import dev.jarvis.app.net.ConversationSearchHit
import dev.jarvis.app.net.WireJson
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchTextTest {
    @Test
    fun searchHitsDecode() {
        val hits = WireJson.decodeFromString(
            ListSerializer(ConversationSearchHit.serializer()),
            """[{"conversation":{"id":"c1","title":"Trip","updatedAt":5},"messageId":"m9","role":"assistant","snippet":{"text":"…the train to Leeds…","ranges":[[14,19]]},"titleMatch":false,"matches":2},{"conversation":{"id":"c2","title":"Leeds"},"titleMatch":true,"matches":0}]""",
        )
        assertEquals("m9", hits[0].messageId)
        assertEquals("Leeds", hits[0].snippet!!.text.substring(14, 19))
        assertNull(hits[1].messageId)
        assertTrue(hits[1].titleMatch)
    }

    @Test
    fun highlightRangesAreClampedSortedAndMerged() {
        assertEquals(listOf(0 until 3, 5 until 9), SearchText.ranges(listOf(listOf(5, 7), listOf(0, 3), listOf(6, 9)), 20))
        assertEquals(listOf(8 until 10), SearchText.ranges(listOf(listOf(8, 50), listOf(-4, -1), listOf(3, 3), listOf(1)), 10))
    }

    @Test
    fun queriesWithoutWordsAreNotSent() {
        assertNull(SearchText.normalize("   "))
        assertNull(SearchText.normalize("?!"))
        assertEquals("train leeds", SearchText.normalize("  train \n leeds "))
    }

    @Test
    fun olderPcIsRecognised() {
        assertTrue(SearchText.isUnknownMethod("Unknown method: conversations.search"))
        assertFalse(SearchText.isUnknownMethod("Database busy"))
        assertFalse(SearchText.isUnknownMethod(null))
    }
}
