package dev.jarvis.app.reminders

import org.junit.Assert.assertEquals
import org.junit.Test

/** A reminder snoozed on the phone keeps its own words, without core's note on why it went off late. */
class SnoozeLabelTest {
    @Test
    fun theLateNoteIsTakenOffWhicheverNameThePcUses() {
        // A PC from before the rename still says Jarvis.
        for (n in listOf("Argus", "Jarvis")) {
            assertEquals(n, "Take the bins out", Backups.snoozeLabel("Reminder", "Take the bins out (missed while $n was off)"))
        }
        assertEquals("Take the bins out", Backups.snoozeLabel("Reminder", "Take the bins out (due 7:30 AM)"))
        assertEquals("Take the bins out", Backups.snoozeLabel("Reminder", "Take the bins out"))
        // Nothing but the note: the title stands in.
        assertEquals("Reminder", Backups.snoozeLabel("Reminder", "(missed while Argus was off)"))
        assertEquals("Reminder", Backups.snoozeLabel("Reminder", " (missed while Jarvis was off)"))
        // Another name in brackets is the reminder's own words.
        assertEquals("Call Sam (missed while Friday was off)", Backups.snoozeLabel("Reminder", "Call Sam (missed while Friday was off)"))
    }
}
