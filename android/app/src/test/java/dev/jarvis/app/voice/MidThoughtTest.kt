package dev.jarvis.app.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MidThoughtTest {
    @Test fun cutOffRequests() {
        // The owner's own cut-offs, then the desktop's cases.
        for (t in listOf(
            "Set my alarm for", "Turn", "Call me at 4:00 p.m. And tell me to", "set an alarm for 6 and",
            "turn on the", "Turn on the.", "remind me to buy um", "um", "what's the weather in,", "text Sam that…",
            "put milk on my", "Set", "wake me up at",
        )) assertTrue(t, MidThought.endsMidThought(t))
    }

    @Test fun wholeRequests() {
        for (t in listOf(
            "Set my alarm for 6:45", "turn on the lights", "turn it on", "what time is it?", "lights off!", "okay",
            "thanks", "Argus", "call me at 4 and tell me to call Sam", "I think so", "", "  ",
        )) assertFalse(t, MidThought.endsMidThought(t))
    }

    @Test fun joining() {
        assertEquals("Set my alarm for 6:45", MidThought.join("Set my alarm for", "6:45"))
        assertEquals("turn on the lights", MidThought.join("turn on the…", "lights"))
        assertEquals("turn on the lights", MidThought.join("Turn on the.", "lights").replaceFirstChar { it.lowercase() })
        assertEquals("Call me at 4:00 p.m. And tell me to take the bins out", MidThought.join("Call me at 4:00 p.m. And tell me to", "take the bins out"))
        assertEquals("text Sam, I'm late", MidThought.join("text Sam,", "I'm late"))
        assertEquals("lights", MidThought.join("", "lights"))
        assertEquals("Turn", MidThought.join("Turn", " "))
    }

    @Test fun oneRequestOverSeveralListens() {
        val r = MidThought.Request()
        assertNull(r.final("Call me at 4 p.m. and tell me to"))
        assertTrue(r.waiting)
        assertEquals("Call me at 4 p.m. and tell me to take the", r.shown("take the"))
        // Still mid-thought: a second extra listen.
        assertNull(r.final("take the"))
        // Two extra listens at most: the third piece is taken whatever it ends on.
        assertEquals("Call me at 4 p.m. and tell me to take the bins and", r.final("bins and"))
        assertFalse(r.waiting)
    }

    @Test fun aWholeRequestGoesAtOnce() {
        val r = MidThought.Request()
        assertEquals("set an alarm for 6:45", r.final("set an alarm for 6:45"))
        assertFalse(r.waiting)
    }

    @Test fun stopTappedTakesItAsItIs() {
        val r = MidThought.Request()
        assertEquals("Set my alarm for", r.final("Set my alarm for", mayWait = false))
    }

    @Test fun nothingMoreSaid() {
        val r = MidThought.Request()
        assertNull(r.final("Set my alarm for"))
        assertEquals("Set my alarm for", r.silence())
        assertEquals("", r.silence())
        assertFalse(r.waiting)
    }

    @Test fun wordsThatAreWholeOnTheirOwnGoAtOnce() {
        for (t in listOf("Cancel", "cancel.", "Stop", "Play", "Please", "Never mind")) assertFalse(t, MidThought.endsMidThought(t))
    }

    @Test fun aOneWordAnswerToAQuestionIsWhole() {
        // Argus asked "Call or text?" / "Who should I text?": "Text", "Will", "Start" are answers.
        for (t in listOf("Text", "Will", "Start", "Call")) assertFalse(t, MidThought.endsMidThought(t, lone = false))
        // A dangling end is still unfinished.
        assertTrue(MidThought.endsMidThought("text Sam and", lone = false))
        val r = MidThought.Request()
        assertEquals("Text", r.final("Text", lone = false))
        assertNull(r.final("Text"))
    }
}
