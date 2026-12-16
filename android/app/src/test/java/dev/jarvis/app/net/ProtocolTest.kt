package dev.jarvis.app.net

import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    @Test
    fun settingsFromOlderCoreHaveNoAnnounceOrBriefing() {
        val s = WireJson.decodeFromString(Settings.serializer(), """{"provider":"claude","appearance":{"orb":"rose"}}""")
        assertNull(s.announce)
        assertNull(s.briefing)
        assertEquals("void", s.appearance.scene)
    }

    @Test
    fun settingsWith13Fields() {
        val s = WireJson.decodeFromString(
            Settings.serializer(),
            """{"announce":{"speak":true,"quietHours":{"enabled":true,"start":"23:00","end":"06:30"}},"briefing":{"auto":true},"appearance":{"orb":"ice","scene":"sakura"}}""",
        )
        assertTrue(s.announce!!.speak)
        assertEquals("23:00", s.announce!!.quietHours.start)
        assertTrue(s.briefing!!.auto)
        assertEquals("sakura", s.appearance.scene)
    }

    @Test
    fun chatMessageWithAttachments() {
        val m = WireJson.decodeFromString(
            ChatMessage.serializer(),
            """{"id":"m1","conversationId":"c1","role":"user","text":"look","createdAt":5,"source":"phone-share",
               "attachments":[{"id":"a1","name":"shot.png","mime":"image/jpeg","bytes":1234,"kind":"image","thumb":"data:image/jpeg;base64,AA=="},
                              {"id":"a2","name":"notes.pdf","mime":"application/pdf","bytes":99,"kind":"document","chars":0},
                              {"id":"a3","name":"x","mime":"x/y","bytes":1,"kind":"hologram"}]}""",
        )
        assertEquals(3, m.attachments!!.size)
        assertEquals("image", m.attachments!![0].kind)
        assertEquals(0, m.attachments!![1].chars)
        assertEquals("hologram", m.attachments!![2].kind)
        assertTrue(Sources.isPhone(m.source))
    }

    @Test
    fun notifyIsTolerantOfMissingFields() {
        val old = WireJson.decodeFromString(NotifyEvent.serializer(), """{"id":"n","title":"Hi","body":"x","level":"info"}""")
        assertNull(old.timerId)
        assertFalse(old.silent)
        val new = WireJson.decodeFromString(
            NotifyEvent.serializer(),
            """{"id":"n","title":"Tea","body":"","level":"info","timerId":"t1","conversationId":"c9","silent":true}""",
        )
        assertEquals("t1", new.timerId)
        assertEquals("c9", new.conversationId)
        assertTrue(new.silent)
    }

    @Test
    fun timerPausedIsAdditive() {
        val old = WireJson.decodeFromString(TimerInfo.serializer(), """{"id":"a","kind":"routine","label":"x","dueAt":1}""")
        assertFalse(old.paused)
        val new = WireJson.decodeFromString(TimerInfo.serializer(), """{"id":"a","kind":"routine","label":"x","dueAt":1,"paused":true}""")
        assertTrue(new.paused)
        // A repeating reminder's notification names its run; the phone passes it back unchanged.
        val n = WireJson.decodeFromString(NotifyEvent.serializer(), """{"id":"n","title":"Reminder","body":"Meds","level":"info","timerId":"tm_1~1795266000000"}""")
        assertEquals("tm_1~1795266000000", n.timerId)
    }

    @Test
    fun timersList() {
        val list = WireJson.decodeFromString(
            ListSerializer(TimerInfo.serializer()),
            """[{"id":"a","kind":"reminder","label":"Call the dentist","dueAt":100,"createdAt":1},
                {"id":"b","kind":"routine","label":"Briefing","dueAt":200,"createdAt":1,"repeat":{"freq":"weekdays","time":"08:00"},"prompt":"Brief me"}]""",
        )
        assertEquals(2, list.size)
        assertEquals("weekdays", list[1].repeat!!.freq)
    }

    @Test
    fun conversationSettledAt() {
        val open = WireJson.decodeFromString(ConversationSummary.serializer(), """{"id":"c","title":"t","updatedAt":1,"provider":"x","model":"y","messageCount":2,"settledAt":null}""")
        assertFalse(open.settled)
        val settled = WireJson.decodeFromString(ConversationSummary.serializer(), """{"id":"c","settledAt":42}""")
        assertTrue(settled.settled)
    }

    @Test
    fun uploadOmitsNullThumb() {
        val json = WireJson.encodeToString(AttachmentUpload.serializer(), AttachmentUpload("a.pdf", "application/pdf", "AAA="))
        assertFalse(json.contains("thumb"))
    }

    @Test
    fun messagesRemoved() {
        val r = WireJson.decodeFromString(MessagesRemoved.serializer(), """{"conversationId":"c","messageIds":["a","b"]}""")
        assertEquals(listOf("a", "b"), r.messageIds)
    }

    @Test
    fun notifyRunKeysAreOptional() {
        val n = WireJson.decodeFromString(NotifyEvent.serializer(), """{"id":"n","title":"Reminder","body":"Meds","level":"info","timerId":"tm_1","runKeys":["tm_1~5"]}""")
        assertEquals(listOf("tm_1~5"), n.runKeys)
        assertEquals(null, WireJson.decodeFromString(NotifyEvent.serializer(), """{"id":"n","title":"Hi"}""").runKeys)
    }
}
