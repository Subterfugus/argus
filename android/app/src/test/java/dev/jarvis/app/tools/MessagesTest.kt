package dev.jarvis.app.tools

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessagesTest {
    private val now = 1_700_000_000_000L
    private val min = 60_000L
    private val gm = "com.google.android.apps.messaging"

    private fun wa(chat: String, sender: String?, text: String, at: Long, group: Boolean = false, key: String = "wa|$chat") =
        Messages.fromNotification(key, "com.whatsapp", "WhatsApp", chat, text, at, if (group) chat else null, group, listOf(StyleMsg(text, at, sender)))

    @Test fun messagingStyleKeepsEachIncomingMessageAndDropsTheUsersOwn() {
        val style = listOf(
            StyleMsg("Are you coming?", now - 10 * min, "Mom"),
            StyleMsg("Yes, leaving now", now - 9 * min, null),
            StyleMsg("Bring bread", now - 2 * min, "Mom"),
        )
        val all = Messages.fromNotification("k1", gm, "Messages", "Mom", "Bring bread", now, null, false, style)
        // The user's own reply is kept (for catch-ups) but flagged, never "new" and never read out.
        assertEquals(listOf(false, true, false), all.map { it.mine })
        assertFalse(all[1].unread)
        assertEquals("Me", all[1].sender)
        assertTrue(Messages.select(all, null, null, emptySet(), now, 10).none { it.mine })
        val msgs = all.filter { !it.mine }
        assertEquals(listOf("Are you coming?", "Bring bread"), msgs.map { it.text })
        assertTrue(msgs.all { it.chat == "Mom" && it.sender == "Mom" && !it.sms && it.key == "k1" && it.unread })
        assertEquals(now - 2 * min, msgs.last().at)
        // Re-posted with the same messages: the same ids, so "new" doesn't repeat them.
        assertEquals(all.map { it.id }, Messages.fromNotification("k1", gm, "Messages", "Mom", "", now + min, null, false, style).map { it.id })
    }

    @Test fun groupChatsReplyToTheGroupAndNameTheSender() {
        val style = listOf(StyleMsg("lol", now - min, "Dad"), StyleMsg("dinner sunday?", now, "Sis"))
        val msgs = Messages.fromNotification("k", "com.whatsapp", "WhatsApp", "Family: Sis", "dinner sunday?", now, "Family (2 messages)", true, style)
        assertEquals(listOf("Family", "Family"), msgs.map { it.chat })
        assertEquals(listOf("Dad", "Sis"), msgs.map { it.sender })
        // Not flagged as a group by the app, but two people wrote: still a group.
        val unflagged = Messages.fromNotification("k", "x", "X", "Family", "", now, "Family", false, style)
        assertTrue(unflagged.all { it.group })
        val text = Messages.format(msgs.reversed(), { true }, now)
        assertEquals(
            "Family (WhatsApp group) — reply: phone_reply to=\"Family\" app=\"WhatsApp\"\n- just now, Sis: dinner sunday?\n- 1 min ago, Dad: lol\n" + Messages.REPLY_HINT,
            text,
        )
    }

    @Test fun plainNotificationsAreOneMessageFromTheTitle() {
        val msgs = Messages.fromNotification("k", "org.thoughtcrime.securesms", "Signal", "Alex (3 messages)", "on my way", now, null, false, null)
        assertEquals(1, msgs.size)
        assertEquals("Alex", msgs[0].chat)
        assertTrue(Messages.fromNotification("k", "x", "X", "", "text", now, null, false, null).isEmpty())
        assertTrue(Messages.fromNotification("k", "x", "X", "Alex", " ", now, null, false, null).isEmpty())
        // No way to reply: no reply hint either.
        assertEquals("Alex (Signal) — can't reply from here\n- just now: on my way", Messages.format(msgs, { false }, now))
    }

    @Test fun smsRowsUseTheContactNameOrTheNumber() {
        val named = Messages.fromSmsRow(42, "+14155550123", "Running late", now, read = false, name = "Mom", pkg = gm, app = "Messages")!!
        assertEquals("sms:42", named.id)
        assertTrue(named.sms && named.unread)
        assertEquals("Mom", named.chat)
        assertEquals("+14155550123", named.number)
        val unknown = Messages.fromSmsRow(43, "415-555-0199", "hi", now, read = true, name = null, pkg = gm, app = "Messages")!!
        assertEquals("415-555-0199", unknown.chat)
        assertFalse(unknown.unread)
        assertNull(Messages.fromSmsRow(44, "123", "  ", now, false, null, gm, "Messages"))
    }

    @Test fun aNotificationShowingAnInboxSmsIsNotCountedTwice() {
        val sms = listOf(Messages.fromSmsRow(1, "+14155550123", "Bring bread", now - min, false, "Mom", gm, "Messages")!!)
        val shown = Messages.fromNotification("k", gm, "Messages", "Mom", "Bring bread", now, null, false, listOf(StyleMsg("Bring bread", now - min + 2000, "Mom")))
        val rcs = Messages.fromNotification("k2", gm, "Messages", "Alex", "Hey", now, null, false, listOf(StyleMsg("Hey", now, "Alex")))
        val all = Messages.merge(sms, shown + rcs)
        assertEquals(listOf("Hey", "Bring bread"), all.map { it.text })
        assertTrue(all.last().sms)
    }

    @Test fun newMeansUnreadInTheAppAndNotReadOutYet() {
        val a = wa("Alex", "Alex", "one", now - 5 * min)[0]
        val b = wa("Sam", "Sam", "two", now - 3 * min)[0]
        val read = Messages.fromSmsRow(5, "+15555550100", "old", now - min, read = true, name = "Mom", pkg = gm, app = "Messages")!!
        val stale = wa("Kim", "Kim", "last week", now - 5 * 24 * 60 * min)[0]
        val all = listOf(a, b, read, stale)
        assertEquals(listOf("two", "one"), Messages.select(all, null, null, emptySet(), now, 5).map { it.text })
        assertEquals(listOf("one"), Messages.select(all, null, null, setOf(b.id), now, 5).map { it.text })
        assertEquals(listOf("two"), Messages.select(all, null, null, emptySet(), now, 1).map { it.text })
    }

    @Test fun byPersonReadsTheirLatestWhetherReadOrNot() {
        val mom = Messages.fromSmsRow(5, "+1 (415) 555-0123", "old one", now - 60 * min, read = true, name = null, pkg = gm, app = "Messages")!!
        val mom2 = Messages.fromSmsRow(6, "+14155550123", "newer", now - min, read = true, name = "Mom", pkg = gm, app = "Messages")!!
        val alex = wa("Alex", "Alex", "hey", now)[0]
        val all = listOf(mom, mom2, alex)
        assertEquals(listOf("newer"), Messages.select(all, "mom", null, emptySet(), now, 5).map { it.text })
        // The contact's number also finds rows from before the number was saved.
        assertEquals(listOf("newer", "old one"), Messages.select(all, "Mom", "415-555-0123", setOf(mom.id, mom2.id), now, 5).map { it.text })
        assertEquals(listOf("hey"), Messages.select(all, "alex", null, emptySet(), now, 5).map { it.text })
        assertTrue(Messages.select(all, "Jordan", null, emptySet(), now, 5).isEmpty())
    }

    @Test fun resultSaysHowToReplyPerConversation() {
        val sms = Messages.fromSmsRow(6, "+14155550123", "Bring bread", now - 5 * min, false, "Mom", gm, "Messages")!!
        val alex = wa("Alex", "Alex", "running late", now - 2 * 60 * min)[0]
        val gone = Messages.fromNotification("k", "org.thoughtcrime.securesms", "Signal", "Sam", "ok", now - 30 * min, null, false, null)[0]
        val text = Messages.format(listOf(sms, alex, gone), { it.pkg == "com.whatsapp" }, now)
        assertEquals(
            listOf(
                "Mom (Messages, text) — reply: phone_send_sms contact=\"Mom\"",
                "- 5 min ago: Bring bread",
                "Alex (WhatsApp) — reply: phone_reply to=\"Alex\" app=\"WhatsApp\"",
                "- 2 h ago: running late",
                "Sam (Signal) — can't reply from here",
                "- 30 min ago: ok",
                Messages.REPLY_HINT,
            ).joinToString("\n"),
            text,
        )
    }

    private fun t(chat: String, app: String, pkg: String, senders: Set<String> = setOf(chat), at: Long = now) = ReplyTarget("$pkg|$chat", pkg, app, chat, senders, at)

    @Test fun replyGoesToTheNamedConversationInTheNamedApp() {
        val targets = listOf(
            t("Alex Kim", "WhatsApp", "com.whatsapp"),
            t("Alex Kim", "Signal", "org.thoughtcrime.securesms"),
            t("Mom", "Messages", gm),
            t("Family", "WhatsApp", "com.whatsapp", setOf("Dad", "Sis")),
        )
        val wa = Messages.resolve(targets, "Alex", "WhatsApp")
        assertEquals("com.whatsapp", (wa as Messages.Resolution.Found).target.pkg)
        assertEquals("org.thoughtcrime.securesms", (Messages.resolve(targets, "alex kim", "signal") as Messages.Resolution.Found).target.pkg)
        assertEquals("Mom", (Messages.resolve(targets, "mum", null) as Messages.Resolution.Found).target.chat)
        assertEquals("Family", (Messages.resolve(targets, "Family", "whatsapp") as Messages.Resolution.Found).target.chat)
        // Same name in two apps and no app named: ask, don't guess.
        val both = Messages.resolve(targets, "Alex", null)
        assertTrue(both is Messages.Resolution.Ambiguous)
        assertEquals(2, (both as Messages.Resolution.Ambiguous).options.size)
        assertEquals(Messages.Resolution.None, Messages.resolve(targets, "Jordan", null))
        assertEquals(Messages.Resolution.None, Messages.resolve(targets, "Mom", "WhatsApp"))
    }

    @Test fun twoDifferentPeopleWithCloseNamesAreNeverGuessed() {
        val targets = listOf(t("Alex Kim", "WhatsApp", "com.whatsapp"), t("Alex Park", "WhatsApp", "com.whatsapp"))
        assertTrue(Messages.resolve(targets, "Alex", "WhatsApp") is Messages.Resolution.Ambiguous)
        assertNotNull((Messages.resolve(targets, "Alex Park", "WhatsApp") as? Messages.Resolution.Found))
    }

    @Test fun numbersMatchAcrossFormats() {
        assertTrue(Messages.sameNumber("+1 (415) 555-0123", "4155550123"))
        assertTrue(Messages.sameNumber("+44 7700 900123", "07700900123"))
        assertFalse(Messages.sameNumber("4155550123", "4155550124"))
        assertFalse(Messages.sameNumber("123", "123"))
    }

    @Test fun ages() {
        assertEquals("just now", Messages.ago(now - 10_000, now))
        assertEquals("5 min ago", Messages.ago(now - 5 * min, now))
        assertEquals("3 h ago", Messages.ago(now - 3 * 60 * min, now))
        assertEquals("yesterday", Messages.ago(now - 30 * 60 * min, now))
        assertEquals("3 days ago", Messages.ago(now - 3 * 24 * 60 * min, now))
    }

    @Test fun aCatchUpReadsTheWholeGroupFromJustBeforeTheFirstUnreadMessageWithTheUsersReplies() {
        val style = (1..8).map { i -> StyleMsg("message $i", now - (20 - i) * min, if (i == 6) null else if (i % 2 == 0) "Dad" else "Sis") }
        val msgs = Messages.fromNotification("k", "com.whatsapp", "WhatsApp", "Family", "", now, "Family", true, style)
            // The first four were read in WhatsApp already (their notification went away).
            .mapIndexed { i, m -> if (i < 4) m.copy(unread = false) else m }
        val other = wa("Alex", "Alex", "hi", now - min)
        val t = Messages.thread(msgs + other, "family", null, null, now)
        assertEquals((2..8).map { "message $it" }, t.map { it.text })
        assertTrue(t.single { it.text == "message 6" }.mine)
        // A time range instead: everything since then.
        assertEquals(listOf("message 7", "message 8"), Messages.thread(msgs, "Family", null, now - 13 * min - 1, now).map { it.text })
        // No chat named: every chat with something unread.
        assertEquals(setOf("Family", "Alex"), Messages.thread(msgs + other, null, null, null, now).map { it.chat }.toSet())
        val json = Messages.threadJson(t, listOf("a note"))
        assertTrue(json, json.startsWith("{\"chats\":[{\"chat\":\"Family\",\"app\":\"WhatsApp\",\"group\":true,\"messages\":[{\"from\":\"Dad\""))
        assertTrue(json.contains("\"from\":\"Me\",\"time\":${now - 14 * min},\"text\":\"message 6\",\"mine\":true"))
        assertTrue(json.endsWith("\"notes\":[\"a note\"]}"))
    }

    @Test fun longGroupMessagesAreKeptWholeButShortenedWhenReadOut() {
        val long = "word ".repeat(200).trim()
        val m = wa("Family", "Dad", long, now, group = true)
        assertEquals(long, m.single().text)
        val shown = Messages.format(m, { false }, now)
        assertTrue(shown.length < 420 && shown.endsWith("…"))
    }
}
