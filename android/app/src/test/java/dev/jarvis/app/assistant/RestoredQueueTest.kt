package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatQueue
import dev.jarvis.app.net.QueuedMessage
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.WireJson
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class RestoredQueueTest {
    private fun q(id: String, restored: Boolean = false) = QueuedMessage(id = id, conversationId = "c1", text = id, restored = restored)

    @Test
    fun heldOnTheWireIsRestoredHere() {
        val all = WireJson.decodeFromString(
            ListSerializer(QueuedMessage.serializer()),
            """[{"id":"m1","conversationId":"c1","text":"lights off at 11","createdAt":5,"held":true},
                {"id":"m2","conversationId":"c1","text":"thanks","createdAt":6,"held":false},
                {"id":"m3","conversationId":"c1","text":"and Saturday?","createdAt":7}]""",
        )
        assertEquals(listOf(true, false, false), all.map { it.restored })
    }

    @Test
    fun anOlderPcNeverSendsHeld() {
        val e = WireJson.decodeFromString(ChatQueue.serializer(), """{"conversationId":"c1","items":[{"id":"m1","conversationId":"c1","text":"hi","createdAt":1,"source":"phone-text"}]}""")
        assertFalse(e.items.single().restored)
        assertTrue(RestoredQueue.restored(e.items).isEmpty())
        assertEquals("Sends when Argus finishes", RestoredQueue.waitingCaption(e.items))
    }

    @Test
    fun restoredOnesAreNotWaiting() {
        val items = listOf(q("a", restored = true), q("b"), q("c", restored = true), q("d"))
        assertEquals(listOf("b", "d"), RestoredQueue.waiting(items).map { it.id })
        assertEquals(listOf("a", "c"), RestoredQueue.restored(items).map { it.id })
        assertEquals("Send in order when Argus finishes", RestoredQueue.waitingCaption(items))
        // Only restored ones: nothing is waiting to send, so no "Sends when Argus finishes".
        assertNull(RestoredQueue.waitingCaption(listOf(q("a", restored = true))))
        assertNull(RestoredQueue.waitingCaption(emptyList()))
        assertEquals("Sends when Argus finishes", RestoredQueue.waitingCaption(listOf(q("a", restored = true), q("b"))))
    }

    @Test
    fun aRefusedSendShowsThePcsWords() {
        assertEquals("Couldn't send it: That message isn't waiting for review.", RestoredQueue.sendFailed(RpcException("That message isn't waiting for review.")))
        assertEquals("Couldn't reach your PC to send it.", RestoredQueue.sendFailed(IOException("timeout")))
        assertEquals("Couldn't reach your PC to send it.", RestoredQueue.sendFailed(RpcException("")))
    }

    @Test
    fun theNoteSaysWhatItIs() {
        assertEquals("From the backup you restored. It may already have been sent.", RestoredQueue.NOTE)
    }
}
