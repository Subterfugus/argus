package dev.jarvis.app.assistant

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FollowUpTest {
    @Test
    fun aReplyEndingInAQuestionListensAgain() {
        assertTrue(FollowUp.wants("Done. Want me to set another one?"))
        assertTrue(FollowUp.wants("Shall I call **Mum**?**  "))
        assertTrue(FollowUp.wants("He asked \"are you coming?\""))
        assertFalse(FollowUp.wants("Timer set for ten minutes."))
        assertFalse(FollowUp.wants("Is it? No, it's Tuesday."))
        assertFalse(FollowUp.wants(""))
    }
}
