package dev.jarvis.app.assist

import dev.jarvis.app.assistant.Phase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QuickCloseTest {
    private val done = QuickClose.Snapshot(
        quickEntry = true, asked = true, touched = false, phase = Phase.IDLE, alwaysOn = false, waiting = false,
        replyText = "Done, the bedroom lights are off.",
    )

    @Test fun aShortWrittenAnswerClosesAfterAMoment() {
        assertEquals(QuickClose.AFTER_WRITTEN_MS, QuickClose.delayMs(done))
    }

    @Test fun aShortSpokenAnswerClosesSooner() {
        assertEquals(QuickClose.AFTER_SPOKEN_MS, QuickClose.delayMs(done.copy(spoken = true)))
    }

    @Test fun staysWhileAnythingIsUnderWay() {
        for (p in listOf(Phase.LISTENING, Phase.THINKING, Phase.SPEAKING)) assertNull(QuickClose.delayMs(done.copy(phase = p)))
        assertNull(QuickClose.delayMs(done.copy(waiting = true)))
        assertNull(QuickClose.delayMs(done.copy(replyText = null)))
    }

    @Test fun staysWhenTheOwnerIsUsingIt() {
        assertNull(QuickClose.delayMs(done.copy(touched = true)))
        assertNull(QuickClose.delayMs(done.copy(alwaysOn = true)))
        assertNull(QuickClose.delayMs(done.copy(asked = false)))
        assertNull(QuickClose.delayMs(done.copy(quickEntry = false)))
    }

    @Test fun staysForAnswersMeantToBeRead() {
        assertNull(QuickClose.delayMs(done.copy(replyText = "x".repeat(QuickClose.SHORT_CHARS + 1))))
        assertNull(QuickClose.delayMs(done.copy(replyHasVisual = true)))
        assertNull(QuickClose.delayMs(done.copy(replyError = true)))
        assertNull(QuickClose.delayMs(done.copy(replyOffersHold = true)))
        assertNull(QuickClose.delayMs(done.copy(replyText = "Which lights, the bedroom or the hall?")))
        assertNull(QuickClose.delayMs(done.copy(replyText = "  ")))
    }
}
