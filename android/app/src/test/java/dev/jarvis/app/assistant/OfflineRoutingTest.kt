package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConnState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineRoutingTest {
    @Test
    fun reconnectingWaitsInsteadOfAnsweringOffline() {
        assertEquals(OfflineRouting.Route.ONLINE, OfflineRouting.route(ConnState.Connected("Home-PC", "10.0.0.2", "1.7.0")))
        assertEquals(OfflineRouting.Route.WAIT, OfflineRouting.route(ConnState.Connecting("Home-PC")))
        assertEquals(OfflineRouting.Route.WAIT, OfflineRouting.route(ConnState.Idle("Home-PC")))
        assertEquals(OfflineRouting.Route.OFFLINE, OfflineRouting.route(ConnState.Offline("Home-PC", "No answer", 0)))
        assertEquals(OfflineRouting.Route.OFFLINE, OfflineRouting.route(ConnState.Rejected("Home-PC")))
        assertEquals(OfflineRouting.Route.OFFLINE, OfflineRouting.route(ConnState.Unpaired))
        assertFalse(OfflineRouting.settled(ConnState.Connecting("Home-PC")))
        assertTrue(OfflineRouting.settled(ConnState.Offline("Home-PC", "No answer", 0)))
    }

    @Test
    fun anOfflineAnswerStaysInTheChatItWasAskedIn() {
        assertEquals("c_42", OfflineRouting.target("c_42"))
        assertEquals(ChatStore.LOCAL_ID, OfflineRouting.target(null))
    }

    @Test
    fun reloadingAChatFromThePcKeepsThePhonesAnswers() {
        val server = listOf(msg("m1", 10), msg("m2", 30))
        val existing = listOf(msg("m1", 10), msg("phone-a", 20), msg("phone-b", 40), msg("m-old", 5))
        val merged = OfflineRouting.merge(server, existing)
        // The PC's messages as it sent them; the phone's own ones slotted in by time; stale PC ones dropped.
        assertEquals(listOf("m1", "phone-a", "m2", "phone-b"), merged.map { it.id })
        assertEquals(server, OfflineRouting.merge(server, null))
        assertTrue(OfflineRouting.isLocal(msg("phone-x", 0)))
        assertFalse(OfflineRouting.isLocal(msg("m1", 0)))
    }

    @Test
    fun reloadingAChatKeepsAReplyStillStreaming() {
        val now = 10_000_000L
        val server = listOf(msg("m1", now - 60_000), ChatMessage("u2", "c_42", "user", "and?", now - 2_000))
        // m3 is streaming (not stored on the PC yet); m0 is an old PC message gone from the chat; m9 a reply that
        // never finished long ago.
        val existing = listOf(msg("m0", now - 90_000), msg("m3", now - 1_000), msg("m9", now - 1_000 - OfflineRouting.STREAMING_MAX_MS))
        assertEquals(listOf("m1", "u2", "m3"), OfflineRouting.merge(server, existing, now).map { it.id })
        // A reply that never finished (the PC stopped mid-turn) isn't kept for ever.
        assertEquals(listOf("m1"), OfflineRouting.merge(listOf(msg("m1", 0)), listOf(msg("m9", now - OfflineRouting.STREAMING_MAX_MS - 1)), now).map { it.id })
        // A user message newer than the PC's list isn't kept (the PC stores those at once).
        assertEquals(listOf("m1", "u2"), OfflineRouting.merge(server, listOf(ChatMessage("u9", "c_42", "user", "x", now)), now).map { it.id })
    }

    private fun msg(id: String, at: Long) = ChatMessage(id, "c_42", "assistant", id, at)
}
