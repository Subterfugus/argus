package dev.jarvis.app.assistant

import dev.jarvis.app.net.AttachmentUpload
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OutboxTest {
    private val dir: File = Files.createTempDirectory("outbox").toFile()
    private val t0 = 1_800_000_000_000L
    private var now = t0
    private fun box() = Outbox(dir) { now }

    private fun held(id: String, at: Long, text: String = id, chat: String? = "c1", files: List<String> = emptyList()) =
        HeldMessage(id, "phone-$id", chat ?: ChatStore.LOCAL_ID, chat, text, "phone-text", at, fileNames = files)

    @After
    fun cleanup() {
        dir.deleteRecursively()
    }

    @Test
    fun `held messages and their files survive a restart`() {
        val a = box()
        a.hold(held("a", t0), listOf(AttachmentUpload("pic.jpg", "image/jpeg", "AAAA")))
        a.hold(held("b", t0 + 1, chat = null))
        val b = box()
        assertEquals(listOf("a", "b"), b.state.value.items.map { it.id })
        assertEquals(null, b.state.value.items[1].conversationId)
        assertEquals("pic.jpg", b.files("a").single().name)
        assertTrue(b.files("b").isEmpty())
    }

    @Test
    fun `holding the same message twice keeps one`() {
        val o = box()
        o.hold(held("a", t0))
        o.hold(held("a", t0 + 5))
        o.hold(held("a2", t0).copy(localMessageId = "phone-a"))
        assertEquals(1, o.state.value.items.size)
    }

    @Test
    fun `flush sends oldest first, stops when the PC is unreachable, and resends the same request id later`() = runBlocking {
        val o = box()
        o.hold(held("late", t0 + 2))
        o.hold(held("first", t0, files = listOf("a.txt")), listOf(AttachmentUpload("a.txt", "text/plain", "aGk=")))
        o.hold(held("second", t0 + 1))
        val sent = mutableListOf<String>()
        var reachable = 1
        val send: suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome = { m, files ->
            if (reachable-- > 0) {
                sent += m.id + "/" + files.size
                SendOutcome.Accepted("conv-${m.id}", "m-${m.id}")
            } else {
                sent += m.id + "!"
                SendOutcome.Unreachable
            }
        }
        assertEquals(1, o.flush(send))
        assertEquals(listOf("first/1", "second!"), sent)
        assertEquals("unsent ones wait, in order", listOf("second", "late"), OutboxRules.due(o.state.value, now).map { it.id })
        assertFalse("a sent message's files are deleted", File(dir, "outbox/first.json").exists())

        reachable = 10
        sent.clear()
        val accepted = mutableListOf<String>()
        assertEquals(2, o.flush(send) { m, r -> accepted += "${m.id}->${r.conversationId}" })
        assertEquals(listOf("second/0", "late/0"), sent)
        assertEquals(listOf("second->conv-second", "late->conv-late"), accepted)
        assertTrue(o.state.value.items.isEmpty())
    }

    @Test
    fun `flushes at the same time never send a message twice`() = runBlocking {
        val o = box()
        o.hold(held("a", t0))
        o.hold(held("b", t0 + 1))
        val sent = mutableListOf<String>()
        val send: suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome = { m, _ ->
            delay(20)
            sent += m.id
            SendOutcome.Accepted("c", null)
        }
        listOf(async { o.flush(send) }, async { o.flush(send) }, async { o.flush(send) }).awaitAll()
        assertEquals(listOf("a", "b"), sent)
    }

    @Test
    fun `cancelled before its turn, it isn't sent`() = runBlocking {
        val o = box()
        o.hold(held("a", t0))
        o.hold(held("b", t0 + 1))
        val sent = mutableListOf<String>()
        o.flush({ m, _ ->
            sent += m.id
            if (m.id == "a") o.cancel("b")
            SendOutcome.Accepted("c", null)
        })
        assertEquals(listOf("a"), sent)
    }

    @Test
    fun `refused by the PC, it stays with the reason and the rest still go`() = runBlocking {
        val o = box()
        o.hold(held("gone", t0))
        o.hold(held("ok", t0 + 1))
        val n = o.flush({ m, _ -> if (m.id == "gone") SendOutcome.Refused("Conversation not found.") else SendOutcome.Accepted("c", null) })
        assertEquals(1, n)
        val left = o.state.value.items.single()
        assertEquals(HeldState.FAILED, left.state)
        assertEquals("Not sent: Conversation not found.", OutboxRules.caption(left, "Desk"))
    }

    @Test
    fun `after a day it expires with a note instead of sending, and the note goes a day later`() = runBlocking {
        val o = box()
        o.hold(held("a", t0), listOf(AttachmentUpload("a.txt", "text/plain", "aGk=")))
        assertEquals("Sends when Desk is back", OutboxRules.caption(o.state.value.items[0], "Desk"))
        assertEquals(t0 + OutboxRules.HOLD_MS, OutboxRules.nextChange(o.state.value))

        now = t0 + OutboxRules.HOLD_MS - 1
        o.expire()
        assertEquals(HeldState.HELD, o.state.value.items[0].state)

        now = t0 + OutboxRules.HOLD_MS
        var called = false
        assertEquals(0, o.flush({ _, _ -> called = true; SendOutcome.Accepted("c", null) }))
        assertFalse("never sent once expired", called)
        val e = o.state.value.items.single()
        assertEquals(HeldState.EXPIRED, e.state)
        assertEquals("Not sent: your PC wasn't back within a day", OutboxRules.caption(e, null))
        assertTrue("its files stay while the note shows, for Send again", File(dir, "outbox/a.json").exists())
        assertEquals("expired state survives a restart", HeldState.EXPIRED, box().state.value.items.single().state)

        now += OutboxRules.KEEP_ENDED_MS
        o.expire()
        assertTrue(o.state.value.items.isEmpty())
        assertFalse(File(dir, "outbox/a.json").exists())
    }

    // Core's words (core/src/chat.ts RESENT_UNFINISHED): the PC took this request id before and has no reply to it.
    private val resentUnfinished = "Your PC already has this message, but no reply to it: Argus may have stopped partway through. Check the chat before you send it again."

    @Test
    fun `the PC's resent-but-unanswered answer is told apart from a refusal`() {
        assertTrue(OutboxRules.isResentUnfinished(resentUnfinished))
        for (refusal in listOf(
            "That chat was deleted.",
            "That chat was deleted, so this message wasn't sent.",
            "This message waited too long while Argus was off, so it wasn't sent.",
            "Too many messages were waiting in that chat, so this one wasn't sent.",
            "This message was put on hold by a restore and never sent.",
            "This message wasn't sent: Message is empty.",
            "Cancelled.",
            null,
        )) assertFalse(refusal.toString(), OutboxRules.isResentUnfinished(refusal))
    }

    @Test
    fun `one the PC already has but never answered counts as delivered and is never sent again`() = runBlocking {
        val o = box()
        o.hold(held("a", t0, chat = null))
        o.hold(held("b", t0 + 1))
        val sent = mutableListOf<String>()
        val unanswered = mutableListOf<String>()
        val send: suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome = { m, _ ->
            sent += m.id
            if (m.id == "a") SendOutcome.Unanswered else SendOutcome.Accepted("c1", "m")
        }
        assertEquals(1, o.flush(send, onUnanswered = { unanswered += it.id }))
        assertEquals("the rest still go", listOf("a", "b"), sent)
        assertEquals(listOf("a"), unanswered)
        val a = o.state.value.items.single()
        assertEquals(HeldState.UNANSWERED, a.state)
        assertFalse("no Not sent", OutboxRules.caption(a, "Desk").startsWith("Not sent"))
        assertFalse("it was sent: nothing to send again", OutboxRules.canSendAgain(a))
        assertEquals(0, o.flush(send))
        assertEquals("never sent again", listOf("a", "b"), sent)
        assertFalse(o.sendAgain("a", "a2"))
    }

    @Test
    fun `a refused one is never resent by itself, and Send again goes under a new request id with its files`() = runBlocking {
        val o = box()
        o.hold(held("a", t0, files = listOf("a.txt")), listOf(AttachmentUpload("a.txt", "text/plain", "aGk=")))
        val sent = mutableListOf<String>()
        var refuse = true
        val send: suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome = { m, files ->
            sent += m.id + "/" + files.size
            if (refuse) SendOutcome.Refused("This message waited too long while Argus was off, so it wasn't sent.") else SendOutcome.Accepted("c1", "m")
        }
        assertEquals(0, o.flush(send))
        assertEquals(0, o.flush(send))
        assertEquals("tried once: a refusal is final", listOf("a/1"), sent)
        val failed = o.state.value.items.single()
        assertEquals("Not sent: This message waited too long while Argus was off, so it wasn't sent.", OutboxRules.caption(failed, "Desk"))
        assertTrue(OutboxRules.canSendAgain(failed))

        now = t0 + 60_000
        assertTrue(o.sendAgain("a", "a2"))
        val again = o.state.value.items.single()
        assertEquals("a2", again.id)
        assertEquals(HeldState.HELD, again.state)
        assertEquals("phone-a", again.localMessageId)
        assertEquals("a new day to wait from now", now, again.createdAt)
        assertEquals(null, again.reason)

        refuse = true
        o.flush(send)
        assertEquals("refused again: still only once per id, no loop", listOf("a/1", "a2/1"), sent)
        assertTrue(o.sendAgain("a2", "a3"))
        refuse = false
        assertEquals(1, o.flush(send))
        assertEquals(listOf("a/1", "a2/1", "a3/1"), sent)
        assertTrue(o.state.value.items.isEmpty())
        assertFalse(File(dir, "outbox/a3.json").exists())
    }

    @Test
    fun `Send again only for one that wasn't sent`() {
        val o = box()
        o.hold(held("a", t0))
        assertFalse("still waiting", o.sendAgain("a", "a2"))
        assertFalse("unknown", o.sendAgain("x", "x2"))
        assertEquals("a", o.state.value.items.single().id)
    }
}
