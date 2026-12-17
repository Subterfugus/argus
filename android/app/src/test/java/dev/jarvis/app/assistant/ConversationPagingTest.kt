package dev.jarvis.app.assistant

import dev.jarvis.app.net.ConversationSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationPagingTest {
    /** Chats c0 (newest) … c(n-1), one minute apart. */
    private fun chats(from: Int, to: Int) = (from until to).map { ConversationSummary(id = "c$it", updatedAt = 1_000_000L - it * 60_000L) }
    private val empty = ConversationPaging.State(emptyList(), null, false)

    @Test
    fun pagesThroughEverything() {
        var s = ConversationPaging.firstPage(empty, chats(0, 100))
        assertTrue(s.more)
        assertEquals(chats(99, 100)[0].updatedAt, s.cursor)
        s = ConversationPaging.nextPage(s, chats(100, 200))
        assertTrue(s.more)
        s = ConversationPaging.nextPage(s, chats(200, 230))
        assertFalse(s.more)
        assertEquals(230, s.list.size)
        assertEquals((0 until 230).map { "c$it" }, s.list.map { it.id })
    }

    @Test
    fun aShortFirstPageMeansNoMore() {
        val s = ConversationPaging.firstPage(empty, chats(0, 12))
        assertFalse(s.more)
        assertEquals(12, s.list.size)
    }

    @Test
    fun reconnectKeepsOlderPagesAndCursor() {
        var s = ConversationPaging.firstPage(empty, chats(0, 100))
        s = ConversationPaging.nextPage(s, chats(100, 200))
        val cursor = s.cursor
        // A new chat arrived while away: the fresh first page shifts by one.
        val fresh = listOf(ConversationSummary(id = "new", updatedAt = 2_000_000L)) + chats(0, 99)
        s = ConversationPaging.firstPage(s, fresh)
        assertEquals(201, s.list.size)
        assertEquals("new", s.list.first().id)
        assertEquals(cursor, s.cursor)
        assertTrue(s.more)
        assertEquals(s.list.size, s.list.map { it.id }.toSet().size)
    }

    @Test
    fun aChatAlreadyListedIsNotRepeated() {
        var s = ConversationPaging.firstPage(empty, chats(0, 100))
        // Opened from a notification before its page loaded.
        s = s.copy(list = s.list + chats(150, 151))
        s = ConversationPaging.nextPage(s, chats(100, 200))
        assertEquals(200, s.list.size)
    }

    @Test
    fun `empty and short snapshots replace old pages including the last deleted conversation`() {
        val old = ConversationPaging.nextPage(ConversationPaging.firstPage(empty, chats(0, 100)), chats(100, 200))
        assertEquals(empty, ConversationPaging.firstPage(old, emptyList()))
        val result = ConversationPaging.firstPage(old, chats(0, 2))
        assertEquals(chats(0, 2), result.list)
        assertFalse(result.more)
        assertEquals(result.list.last().updatedAt, result.cursor)
    }
}
