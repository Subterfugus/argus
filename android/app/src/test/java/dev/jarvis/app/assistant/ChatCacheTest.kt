package dev.jarvis.app.assistant

import dev.jarvis.app.net.Attachment
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.WireJson
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatCacheTest {
    private fun msg(id: String, chat: String, role: String = "assistant", at: Long = 1) = ChatMessage(id, chat, role, "text $id", at)

    @Test
    fun keepsTheLastOpenedChatsAndOnlyThePcsMessages() {
        val threads = mapOf(
            "a" to listOf(msg("1", "a", "user"), msg("2", "a"), msg(OfflineRouting.LOCAL_PREFIX + "x", "a"), msg("t", "a", "tool")),
            "b" to listOf(msg("3", "b")),
            ChatStore.LOCAL_ID to listOf(msg(OfflineRouting.LOCAL_PREFIX + "y", ChatStore.LOCAL_ID)),
            "only-local" to listOf(msg(OfflineRouting.LOCAL_PREFIX + "z", "only-local")),
        )
        val snap = ChatCacheRules.snapshot(emptyList(), threads, listOf("b", ChatStore.LOCAL_ID, "a", "a", "gone", "only-local"), now = 42)
        assertEquals(listOf("b", "a"), snap.threads.map { it.id })
        assertEquals(listOf("1", "2"), snap.threads[1].messages.map { it.id })
        assertEquals(42L, snap.savedAt)
    }

    @Test
    fun boundsThreadsMessagesListAndThumbnails() {
        val many = (1..30).associate { "c$it" to (1..100).map { n -> msg("c$it-$n", "c$it", at = n.toLong()) } }
        val list = (1..300).map { ConversationSummary("c$it", updatedAt = it.toLong()) }
        val snap = ChatCacheRules.snapshot(list, many, (1..30).map { "c$it" }, now = 1)
        assertEquals(ChatCacheRules.MAX_THREADS, snap.threads.size)
        assertEquals(ChatCacheRules.MAX_MESSAGES, snap.threads[0].messages.size)
        assertEquals("c1-100", snap.threads[0].messages.last().id)
        assertEquals(ChatCacheRules.MAX_CONVERSATIONS, snap.conversations.size)
        assertEquals("c300", snap.conversations.first().id)

        val big = ChatMessage("p", "x", "user", "", 1, attachments = listOf(Attachment(name = "photo.jpg", kind = "image", thumb = "d".repeat(60_000)), Attachment(name = "s.jpg", thumb = "small")))
        val slim = ChatCacheRules.snapshot(emptyList(), mapOf("x" to listOf(big)), listOf("x"), 1).threads.single().messages.single()
        assertNull(slim.attachments!![0].thumb)
        assertEquals("photo.jpg", slim.attachments!![0].name)
        assertEquals("small", slim.attachments!![1].thumb)
    }

    @Test
    fun savedCopyIsOnlyForThePcItCameFrom() {
        val dir = Files.createTempDirectory("chatcache").toFile()
        var owner: String? = "fp-1"
        val cache = ChatCache(dir) { owner }
        cache.save(ChatCacheRules.snapshot(listOf(ConversationSummary("a", "Hello", 5)), mapOf("a" to listOf(msg("1", "a"))), listOf("a"), 9))
        val back = cache.load()!!
        assertEquals("Hello", back.conversations.single().title)
        assertEquals("1", back.threads.single().messages.single().id)
        owner = "fp-2"
        assertNull(cache.load())
        owner = null
        assertNull(cache.load())
        owner = "fp-1"
        cache.clear()
        assertNull(cache.load())
        // A damaged file is dropped, not a crash.
        java.io.File(dir, "chat-cache.json").writeText("{not json")
        assertNull(cache.load())
        assertTrue(WireJson.encodeToString(ChatCacheRules.Snapshot.serializer(), ChatCacheRules.Snapshot()).contains("\"v\":1"))
    }
}
