package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConfirmRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneTurnsTest {
    private val t0 = 1_800_000_000_000L
    private fun reply(id: String, chat: String = "c1", text: String = "Hi", error: String? = null) =
        ChatMessage(id, chat, "assistant", text, t0, error = error)

    @Test
    fun `only this phone's turns are recognised, by message id once accepted`() {
        val own = OwnTurns()
        own.started("turn1", t0, "what's up")
        own.accepted("turn1", "c1", "m_a1", t0 + 100)
        assertNull("a reply to a turn started on the PC", own.finished(reply("m_pc"), t0 + 200))
        assertNull("user messages never finish a turn", own.finished(ChatMessage("m_a1", "c1", "user", "x", t0), t0 + 200))
        val e = own.finished(reply("m_a1"), t0 + 300)
        assertNotNull(e)
        assertEquals("what's up", e!!.userText)
        assertNull("finished once", own.finished(reply("m_a1"), t0 + 400))
        assertTrue(own.isEmpty(t0 + 400))
    }

    @Test
    fun `the briefing finishes on any reply in its chat, and dropped or stale turns never do`() {
        val own = OwnTurns(maxAgeMs = 60_000)
        own.started("brief", t0)
        own.accepted("brief", "c_b", null, t0, anyReply = true)
        assertTrue(own.owns("c_b", t0 + 1))
        assertNotNull(own.finished(reply("m_any", chat = "c_b"), t0 + 2))

        own.started("gone", t0)
        own.accepted("gone", "c1", "m_g", t0)
        own.dropped("gone")
        assertNull(own.finished(reply("m_g"), t0 + 3))

        own.started("old", t0)
        own.accepted("old", "c1", "m_o", t0)
        assertNull("too old to wait for", own.finished(reply("m_o"), t0 + 61_000))
        assertFalse(own.owns("c1", t0 + 61_000))
    }

    @Test
    fun `a reply notifies only for own turns when no Argus screen is up`() {
        assertTrue(ReplyNotices.shouldNotify(own = true, foreground = false, fromOutbox = false, viewingThatChat = false))
        assertFalse("in the app it's on screen already", ReplyNotices.shouldNotify(own = true, foreground = true, fromOutbox = false, viewingThatChat = false))
        assertFalse("turns started on the PC", ReplyNotices.shouldNotify(own = false, foreground = false, fromOutbox = false, viewingThatChat = false))
        assertFalse(ReplyNotices.shouldNotify(own = false, foreground = true, fromOutbox = true, viewingThatChat = false))
        assertTrue("a held message sent later, while you look at another chat", ReplyNotices.shouldNotify(own = true, foreground = true, fromOutbox = true, viewingThatChat = false))
        assertFalse(ReplyNotices.shouldNotify(own = true, foreground = true, fromOutbox = true, viewingThatChat = true))
    }

    @Test
    fun `notification text is plain and short, or the error`() {
        val body = ReplyNotices.body(reply("m", text = "## Plan\n**Two** things:\n- `a`\n- [b](https://x.y)\n\n\n\nend"))
        assertEquals("Plan\nTwo things:\n• a\n• b\n\nend", body)
        assertEquals("Couldn't answer: model offline", ReplyNotices.body(reply("m", text = "", error = "model offline")))
        val long = ReplyNotices.body(reply("m", text = "x".repeat(5_000)), max = 100)
        assertEquals(100, long.length)
        assertTrue(long.endsWith("…"))
    }

    private fun confirm(id: String, chat: String = "c1", tool: String = "files_delete", expiresAt: Long = t0 + 120_000, approveOn: String = "any") =
        ConfirmRequest(id, chat, tool, "Delete?", "", expiresAt = expiresAt, approveOn = approveOn)

    @Test
    fun `approvals post at once for own turns and phone tools, after a wait for PC turns, never once expired`() {
        assertEquals(0L, ApprovalNotices.delayMs(confirm("a"), ownTurn = true, now = t0))
        assertEquals(0L, ApprovalNotices.delayMs(confirm("b", tool = "phone_sms_send"), ownTurn = false, now = t0))
        assertEquals(ApprovalNotices.PC_TURN_DELAY_MS, ApprovalNotices.delayMs(confirm("c"), ownTurn = false, now = t0))
        assertNull(ApprovalNotices.delayMs(confirm("d", expiresAt = t0), ownTurn = true, now = t0))
        assertEquals("no expiry", 0L, ApprovalNotices.delayMs(confirm("e", expiresAt = 0), ownTurn = true, now = t0))
        assertTrue(ApprovalNotices.pcOnly(confirm("f", approveOn = "desktop")))
    }

    @Test
    fun `approval plan schedules new ones in the background, keeps posted ones, cancels answered and expired`() {
        val own = setOf("c_own")
        val pending = listOf(confirm("new", chat = "c_own"), confirm("pc", chat = "c_pc"), confirm("posted"), confirm("old", expiresAt = t0 - 1))
        val p = ApprovalNotices.plan(pending, active = setOf("posted", "old", "answered"), foreground = false, now = t0) { it in own }
        assertEquals(mapOf("new" to 0L, "pc" to ApprovalNotices.PC_TURN_DELAY_MS), p.schedule)
        assertEquals(setOf("old", "answered"), p.cancel)

        val fg = ApprovalNotices.plan(pending, active = setOf("posted"), foreground = true, now = t0) { it in own }
        assertTrue("the sheet shows them in the app", fg.schedule.isEmpty())
        assertTrue("already posted stays until answered", fg.cancel.isEmpty())
    }
}
