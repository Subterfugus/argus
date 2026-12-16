package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadLruTest {
    @Test
    fun letsGoOfTheLeastRecentlyUsedNotTheFirstAdded() {
        val lru = ThreadLru(max = 3)
        listOf("a", "b", "c").forEach(lru::touch)
        lru.touch("a") // opened again: now the most recent
        lru.touch("d")
        assertEquals(listOf("b"), lru.victims(setOf("a", "b", "c", "d")) { false })
    }

    @Test
    fun neverTheOpenChatOrPhoneMessages() {
        val lru = ThreadLru(max = 2)
        listOf("open", "local", "x", "y").forEach(lru::touch)
        val v = lru.victims(setOf("open", "local", "x", "y")) { it == "open" || it == "local" }
        assertEquals(listOf("x", "y"), v)
    }

    @Test
    fun chatsItNeverSawGoFirst() {
        val lru = ThreadLru(max = 2)
        lru.touch("a")
        lru.touch("b")
        assertEquals(listOf("stray"), lru.victims(setOf("a", "b", "stray")) { false })
    }

    @Test
    fun nothingToDoUnderTheLimit() {
        val lru = ThreadLru(max = 24)
        assertTrue(lru.victims(setOf("a", "b")) { false }.isEmpty())
    }

    @Test
    fun ownTurnsListsTheOnesThePcTook() {
        val t = OwnTurns()
        t.started("t1", 1_000, "hi")
        t.started("t2", 1_000, "there")
        t.accepted("t1", "c1", "m1", 1_100)
        assertEquals(listOf("t1"), t.awaiting(2_000).map { it.clientTurnId })
        t.finished(ChatMessage("m1", "c1", "assistant", "done"), 3_000)
        assertTrue(t.awaiting(3_000).isEmpty())
    }
}
