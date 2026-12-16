package dev.jarvis.app.assistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The desktop's table (core/test/voice-alwayson.test.ts), so the phone and the PC take and drop the same lines. */
class AlwaysOnTest {
    private fun ctx(
        named: Boolean = false,
        allowLone: Boolean = false,
        replying: Boolean = false,
        recent: Boolean = false,
        topic: List<String> = emptyList(),
    ) = AlwaysOn.Context(named, allowLone, replying, recent, topic)

    @Test
    fun theWholeUtteranceSwitchesTheMode() {
        for (t in listOf("Keep listening.", "keep listening please", "Argus, stay on", "okay Argus keep listening", "Stay awake.", "Always-on mode.", "turn on always on listening", "listen all the time", "start listening"))
            assertEquals(t, AlwaysOn.Mode.ON, AlwaysOn.command(t))
        for (t in listOf("Stop listening.", "stop listening now", "Go to sleep.", "Argus, go to sleep", "you can stop listening", "turn off always-on", "switch off always on mode", "that's enough listening", "sleep"))
            assertEquals(t, AlwaysOn.Mode.OFF, AlwaysOn.command(t))
        for (t in listOf("stop listening to music", "keep listening for the doorbell", "go to sleep mode on my PC", "put the PC to sleep", "what's always on", "listen to this", "stop", ""))
            assertEquals(t, null, AlwaysOn.command(t))
        // The persona's name is dropped like Argus's.
        assertEquals(AlwaysOn.Mode.ON, AlwaysOn.command("Friday, keep listening", "Friday"))
    }

    @Test
    fun requestsAndQuestionsAreTaken() {
        for (t in listOf(
            "What's the weather tomorrow?",
            "what time is it",
            "Can you add milk to the shopping list",
            "Turn off the PC in an hour.",
            "Remind me to call mum at six.",
            "Set a timer for ten minutes.",
            "I need a reminder for the dentist",
            "I'd like to know the score",
            "how about Friday instead",
            "okay so play some music",
            "Timer for five minutes.",
            "Is it going to rain?",
            "and also check my email",
            "Let's plan the week.",
        )) assertTrue(t, AlwaysOn.verdict(t, ctx()).take)
    }

    @Test
    fun theRoomNoiseAndClosingWordsAreDropped() {
        for (t in listOf(
            "",
            "Um.",
            "Mm-hmm.",
            "yeah yeah",
            "the the the the the",
            "Thanks.",
            "Okay great.",
            "Hello.",
            "And that was the last time I saw him.",
            "He said he'd be home by nine.",
            "The defence has been poor all season.",
            "Stop.",
            "Next.",
        )) assertFalse(t, AlwaysOn.verdict(t, ctx()).take)
    }

    @Test
    fun contextLetsMoreThrough() {
        assertTrue(AlwaysOn.verdict("Argus, that was the last time I saw him", ctx(named = true)).take)
        assertTrue(AlwaysOn.verdict("The blue one, the bigger one", ctx(recent = true)).take)
        for (t in listOf("Stop.", "next", "Yes.", "no thanks")) assertTrue(t, AlwaysOn.verdict(t, ctx(allowLone = true)).take)
        for (t in listOf("Stop.", "Never mind.", "cancel")) assertTrue(t, AlwaysOn.verdict(t, ctx(replying = true)).take)
        for (t in listOf("Yeah.", "Next.", "okay")) assertFalse(t, AlwaysOn.verdict(t, ctx(replying = true)).take)
        assertFalse(AlwaysOn.verdict("thanks", ctx(recent = true)).take)
        assertTrue(AlwaysOn.verdict("The Lisbon flight was cheaper last year.", ctx(topic = listOf("Flights to Lisbon start at 89 pounds on Tuesday."))).take)
        assertFalse(AlwaysOn.verdict("The Lisbon flight was cheaper last year.", ctx(topic = listOf("Your next meeting is at three."))).take)
    }

    @Test
    fun weakTakesDoNotChain() {
        assertFalse(AlwaysOn.verdict("The blue one, the bigger one", ctx(recent = true)).strong)
        assertTrue(AlwaysOn.verdict("What's the weather tomorrow?", ctx()).strong)
    }

    @Test
    fun theNameIsHeardAsAWord() {
        assertTrue(AlwaysOn.named("Argus, what's on today", null))
        assertTrue(AlwaysOn.named("hey friday are you there", "Friday"))
        assertFalse(AlwaysOn.named("the jar is visible", null))
        // A conversation only counts within a minute of something clearly said to Argus; the topic within three.
        val now = 1_000_000L
        val c = AlwaysOn.context("the blue one", now, null, lastSpokeAt = now - 4_000, lastTakenAt = now - 9_000, lastStrongAt = now - 70_000, askedQuestion = false, topic = listOf("x"))
        assertFalse(c.recent)
        assertEquals(listOf("x"), c.topic)
        val d = AlwaysOn.context("the blue one", now, null, lastSpokeAt = now - 4_000, lastTakenAt = 0, lastStrongAt = now - 20_000, askedQuestion = true, topic = emptyList())
        assertTrue(d.recent)
        assertTrue(d.allowLone)
    }

    @Test
    fun repeatAndClosing() {
        for (t in listOf("say that again", "Argus, repeat that please", "pardon?", "what did you say")) assertTrue(t, AlwaysOn.isRepeatRequest(t))
        assertFalse(AlwaysOn.isRepeatRequest("repeat the alarm every day"))
        for (t in listOf("thanks", "Okay, thank you Argus", "that's all", "no thanks")) assertTrue(t, AlwaysOn.isClosingWord(t))
        assertFalse(AlwaysOn.isClosingWord("thanks, now set a timer"))
    }

    /** The app's name, new or old ("Jarvis" is still said out of habit), first or last. */
    @Test fun eitherNameFirstOrLast() {
        for (n in listOf("Argus", "argus", "Jarvis", "jarvis")) {
            assertEquals(n, AlwaysOn.Mode.ON, AlwaysOn.command("$n, keep listening"))
            assertEquals(n, AlwaysOn.Mode.ON, AlwaysOn.command("keep listening $n"))
            assertEquals(n, AlwaysOn.Mode.OFF, AlwaysOn.command("$n go to sleep"))
            assertEquals(n, AlwaysOn.Mode.OFF, AlwaysOn.command("stop listening, $n"))
            assertEquals(n, AlwaysOn.Mode.OFF, AlwaysOn.command("stop listening, $n", "Friday"))
            assertTrue(n, AlwaysOn.named("$n, what's on today", null))
            assertTrue(n, AlwaysOn.named("what's on today $n", null))
            assertTrue(n, AlwaysOn.named("what's on today $n", "Friday"))
            for (t in listOf("$n, say that again", "pardon $n", "repeat that $n", "hey $n what did you say"))
                assertTrue(t, AlwaysOn.isRepeatRequest(t))
            assertTrue(AlwaysOn.isRepeatRequest("pardon $n", "Friday"))
            for (t in listOf("thanks $n", "okay thank you $n")) assertTrue(t, AlwaysOn.isClosingWord(t))
            // Heard with nothing going on, the name alone makes it for Argus.
            val now = 1_000_000L
            val c = AlwaysOn.context("what's on today $n", now, null, lastSpokeAt = 0, lastTakenAt = 0, lastStrongAt = 0, askedQuestion = false, topic = emptyList())
            assertTrue(n, c.named)
        }
    }
}
