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
    private var owner: String? = "A"
    private fun box() = Outbox(dir, { owner }) { now }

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
        runBlocking {
            assertEquals(2, b.flush({ m, files ->
                assertEquals(if (m.id == "a") listOf("pic.jpg") else emptyList(), files.map { it.name })
                SendOutcome.Accepted("c", null)
            }))
        }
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

    private val doc = AttachmentUpload("report.txt", "text/plain", "dGVzdA==")

    @Test
    fun `restart with a different pairing never sends held shares and reconnect to the original works`() = runBlocking {
        box().hold(held("a", t0, chat = null), listOf(doc))
        owner = null
        assertEquals(0, box().flush({ _, _ -> error("Unpaired") }))
        owner = "B"
        val b = box()
        b.hold(held("b", t0 + 1, chat = null))
        assertEquals(1, b.flush({ item, files ->
            assertEquals("b", item.id)
            assertTrue(files.isEmpty())
            SendOutcome.Accepted("new", null)
        }))
        owner = "A"
        assertEquals(1, box().flush({ item, files ->
            assertEquals("a", item.id)
            assertEquals(listOf(doc), files)
            SendOutcome.Accepted("original", null)
        }))
    }

    @Test
    fun `an old manifest without ownership cannot be adopted by the current pairing`() = runBlocking {
        val old = held("legacy", t0, chat = null)
        box().update { OutboxRules.hold(it, old) }
        val reopened = box()
        assertEquals(0, reopened.flush({ _, _ -> error("Unknown origin") }))
        assertEquals(old, reopened.state.value.items.single())
        now += OutboxRules.HOLD_MS
        reopened.expire()
        assertFalse(reopened.sendAgain("legacy", "other"))
        reopened.cancel("legacy")
        assertTrue(box().state.value.items.isEmpty())
    }

    @Test
    fun `a pairing switch during a flush stops before the next send`() = runBlocking {
        val b = box()
        b.hold(held("a", t0))
        b.hold(held("b", t0 + 1))
        assertEquals(1, b.flush({ _, _ ->
            owner = "B"
            SendOutcome.Accepted("chat", null)
        }))
        assertEquals("b", b.state.value.items.single().id)
    }

    @Test
    fun `missing malformed incomplete or substituted payloads require reattachment and never send just text`() = runBlocking {
        for ((n, invalid) in listOf(null, "{", "[]", "changed data").withIndex()) {
            val id = "broken$n"
            box().hold(held(id, t0, chat = null), listOf(doc))
            val path = File(dir, "outbox/$id.json")
            when (invalid) {
                null -> assertTrue(path.delete())
                "changed data" -> path.writeText(path.readText().replace(doc.dataBase64, "AAAA"))
                else -> path.writeText(invalid)
            }
            val b = box()
            assertEquals(0, b.flush({ _, _ -> error("Corrupt file reached callback") }))
            assertEquals(HeldState.MISSING_FILES, box().state.value.items.single().state)
            assertFalse(b.reattach(id, listOf(doc.copy(name = "wrong.txt"))))
            assertFalse(b.reattach(id, listOf(doc, doc)))
            assertTrue(b.reattach(id, listOf(doc)))
            assertEquals(1, box().flush({ m, files ->
                assertEquals(id, m.id)
                assertEquals(listOf(doc), files)
                SendOutcome.Accepted("chat", null)
            }))
        }
    }

    @Test
    fun `valid JSON with the wrong expected name or count is held for review while later sends proceed`() = runBlocking {
        val b = box()
        b.hold(held("wrong", t0, files = listOf("other.txt")), listOf(doc))
        b.hold(held("short", t0, files = listOf(doc.name, doc.name)), listOf(doc))
        b.hold(held("plain", t0))
        assertEquals(1, b.flush({ m, files ->
            assertEquals("plain", m.id)
            assertTrue(files.isEmpty())
            SendOutcome.Accepted("chat", null)
        }))
        assertEquals(listOf("wrong", "short"), box().state.value.items.filter { it.state == HeldState.MISSING_FILES }.map { it.id })
    }

    @Test
    fun `interruption before manifest replacement on send again leaves original payload usable`() = runBlocking {
        val b = box()
        b.hold(held("old", t0), listOf(doc))
        b.flush({ _, _ -> SendOutcome.Refused("No") })
        val obstacle = File(dir, "outbox.json.tmp").apply { mkdir() }
        assertTrue(runCatching { b.sendAgain("old", "new") }.isFailure)
        assertTrue(obstacle.delete())
        assertTrue(box().sendAgain("old", "retry"))
        assertEquals(1, box().flush({ m, files ->
            assertEquals("retry", m.id)
            assertEquals(listOf(doc), files)
            SendOutcome.Accepted("chat", null)
        }))
        assertFalse(File(dir, "outbox/old.json").exists())

        val lost = box()
        lost.hold(held("refused", t0), listOf(doc))
        lost.flush({ _, _ -> SendOutcome.Refused("No") })
        assertTrue(File(dir, "outbox/refused.json").delete())
        assertFalse(lost.sendAgain("refused", "replacement"))
        assertTrue(box().reattach("replacement", listOf(doc)))
        assertEquals(1, box().flush({ m, files ->
            assertEquals("replacement", m.id)
            assertEquals(listOf(doc), files)
            SendOutcome.Accepted("chat", null)
        }))
    }
}
