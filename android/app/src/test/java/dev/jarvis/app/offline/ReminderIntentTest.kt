package dev.jarvis.app.offline

import dev.jarvis.app.offline.PhoneIntent.Clarify
import dev.jarvis.app.offline.PhoneIntent.Remind
import java.time.LocalDateTime
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** "Remind me…" with the PC out of reach: phrasings, the task text, and when it goes off. */
class ReminderIntentTest {
    // Wednesday 18 November 2026.
    private fun wed(h: Int, m: Int = 0) = LocalDateTime.of(2026, 11, 18, h, m)
    private fun nov(d: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 11, d, h, m)
    private val morning = wed(10)
    private val evening = wed(18)
    private val night = wed(22)

    private fun r(input: String, now: LocalDateTime, at: LocalDateTime, text: String) {
        val got = IntentParser.parse(input, now)
        assertEquals(input, Remind(at, text), got)
    }

    // ── the spec's phrasings ──

    @Test fun atABareHourIsTheNextTimeTheClockShowsIt() {
        r("remind me at 5 to call Sam", morning, wed(17), "Call Sam")
        // 6 pm: 5 pm has passed, 5 am comes first.
        r("remind me at 5 to call Sam", evening, nov(19, 5), "Call Sam")
        r("remind me at 12 to eat", morning, wed(12), "Eat")
        r("remind me at 12 to eat", wed(13), nov(19, 0), "Eat")
        r("remind me at 9 to lock up", wed(20), wed(21), "Lock up")
    }

    @Test fun explicitAmPmAndMinutes() {
        r("remind me at 5:30pm to call Sam", morning, wed(17, 30), "Call Sam")
        r("remind me at 5:30pm to call Sam", evening, nov(19, 17, 30), "Call Sam")
        r("remind me at 5:30 p.m. to call Sam", morning, wed(17, 30), "Call Sam")
        r("remind me at 7am to run", morning, nov(19, 7), "Run")
        r("remind me at 17:45 to leave", morning, wed(17, 45), "Leave")
        r("remind me at noon to eat lunch", morning, wed(12), "Eat lunch")
        r("remind me at midnight to take the bins out", morning, nov(19, 0), "Take the bins out")
        r("remind me at five thirty to call Sam", morning, wed(17, 30), "Call Sam")
        r("remind me at half past six to cook", morning, wed(18, 30), "Cook")
        r("remind me at 9 o'clock to stretch", morning, wed(21), "Stretch")
    }

    @Test fun inSomeTime() {
        r("remind me in 20 minutes to check the oven", morning, wed(10, 20), "Check the oven")
        r("remind me in twenty minutes to check the oven", morning, wed(10, 20), "Check the oven")
        r("remind me to check the oven in 20 minutes", morning, wed(10, 20), "Check the oven")
        r("remind me in an hour to stretch", morning, wed(11), "Stretch")
        r("remind me in half an hour to stretch", morning, wed(10, 30), "Stretch")
        r("remind me in 2 hours and 30 minutes to leave", morning, wed(12, 30), "Leave")
        r("remind me in an hour and a half to leave", morning, wed(11, 30), "Leave")
        r("remind me 20 minutes from now to stretch", morning, wed(10, 20), "Stretch")
        r("set a reminder for 10 minutes to check the pasta", morning, wed(10, 10), "Check the pasta")
        // Seconds are kept for relative times (in 90 s is in 90 s).
        r("remind me in 90 seconds to flip it", wed(10, 0), wed(10, 1).plusSeconds(30), "Flip it")
    }

    @Test fun tomorrowAndOtherDaysUseDaytimeHours() {
        r("remind me tomorrow at 9 to email Bob", evening, nov(19, 9), "Email Bob")
        r("remind me tomorrow at 5 to call Sam", morning, nov(19, 17), "Call Sam")
        r("remind me to take my pills tomorrow at 9am", evening, nov(19, 9), "Take my pills")
        r("remind me to take my pills at 9 tomorrow", evening, nov(19, 9), "Take my pills")
        r("remind me tomorrow morning at 7 to run", evening, nov(19, 7), "Run")
        r("remind me tomorrow evening at 7 to call Gran", morning, nov(19, 19), "Call Gran")
        r("remind me on friday at 9 to submit the form", morning, nov(20, 9), "Submit the form")
        r("remind me friday at 3 to pick up the kids", morning, nov(20, 15), "Pick up the kids")
        // The same weekday: today if still ahead, else next week; "next" always next week.
        r("remind me on wednesday at 9 to water the plants", wed(8), wed(9), "Water the plants")
        r("remind me on wednesday at 9 to water the plants", morning, nov(25, 9), "Water the plants")
        r("remind me next wednesday at 9 to water the plants", wed(8), nov(25, 9), "Water the plants")
    }

    @Test fun todayAndTonight() {
        r("remind me tonight at 8 to call mum", morning, wed(20), "Call mum")
        r("set a reminder to call mum at 7 tonight", evening, wed(19), "Call mum")
        r("remind me tonight at 1 to check the dough", night, nov(19, 1), "Check the dough")
        r("remind me today at 9 to stretch", morning, wed(21), "Stretch")
        r("remind me this evening at 6 to stretch", morning, wed(18), "Stretch")
        r("remind me at 9 in the morning to stretch", morning, nov(19, 9), "Stretch")
        assertEquals(Clarify("That time has already passed today. When should I remind you?"), IntentParser.parse("remind me today at 9 to stretch", night))
    }

    @Test fun otherLeadsAndOrders() {
        r("set a reminder for 5pm to call Sam", morning, wed(17), "Call Sam")
        r("set a reminder to call Sam at 5", morning, wed(17), "Call Sam")
        r("create a reminder at 4 to feed the cat", morning, wed(16), "Feed the cat")
        r("reminder to call Sam at 5", morning, wed(17), "Call Sam")
        r("remind me about the meeting at 3", morning, wed(15), "The meeting")
        r("Hey Argus, can you remind me to call Dr. Patel at 4:15 pm please", morning, wed(16, 15), "Call Dr. Patel")
        r("remind me that the parcel comes at 2", morning, wed(14), "The parcel comes")
    }

    @Test fun theTaskKeepsItsWordsAndOtherIntentsDontSteal() {
        // "at 6" wins over "for 2"; numbers in the task stay.
        r("remind me to buy food for 2 dogs at 6", morning, wed(18), "Buy food for 2 dogs")
        // Keywords of other intents inside the task.
        r("remind me to text Mom at 8", morning, wed(20), "Text Mom")
        r("remind me to check the timer at 6", morning, wed(18), "Check the timer")
        r("remind me to call Sam at 5", morning, wed(17), "Call Sam")
        r("remind me to set an alarm at 9", morning, wed(21), "Set an alarm")
        r("remind me to look at the car at 4", morning, wed(16), "Look at the car")
        r("remind me to put the cake in the oven in 20 minutes", morning, wed(10, 20), "Put the cake in the oven")
    }

    @Test fun missingPartsAreAskedFor() {
        assertEquals(Clarify("When should I remind you?"), IntentParser.parse("remind me to call Sam", morning))
        assertEquals(Clarify("What should I remind you about?"), IntentParser.parse("remind me at 5", morning))
        assertEquals(Clarify("What should I remind you about?"), IntentParser.parse("remind me in 10 minutes", morning))
        assertEquals(Clarify("What time tomorrow?"), IntentParser.parse("remind me tomorrow to call Sam", morning))
        assertEquals(Clarify("What time on Friday?"), IntentParser.parse("remind me on friday to call Sam", morning))
        assertEquals(Clarify("What should I remind you about, and when?"), IntentParser.parse("remind me", morning))
        // A length that runs on past what was read (review 1.19 #2): "15 to call Sam" in an hour was set before.
        for (said in listOf(
            "remind me in an hour fifteen to call Sam", "remind me in 10 minutes 30 seconds to call Sam",
            "remind me 10 minutes 30 seconds from now to call Sam",
        )) {
            assertEquals(said, Clarify("When should I remind you?"), IntentParser.parse(said, morning))
        }
        r("remind me in an hour and 15 minutes to call Sam", morning, wed(11, 15), "Call Sam")
        r("remind me to take 2 pills in 10 minutes", morning, wed(10, 10), "Take 2 pills")
    }

    @Test fun notReminders() {
        assertFalse(IntentParser.parse("what are my reminders", morning) is Remind)
        assertFalse(IntentParser.parse("set an alarm for 7", morning) is Remind)
        assertTrue(IntentParser.parse("set a timer for 10 minutes", morning) is PhoneIntent.SetTimer)
    }

    @Test fun alwaysInTheFuture() {
        // Every hour of the day, every bare clock time: never in the past, never more than a day ahead.
        for (h in 0..23) for (m in listOf(0, 30)) {
            val now = wed(h, m)
            for (c in 1..12) {
                val got = IntentParser.parse("remind me at $c to stretch", now)
                assertTrue("$h:$m at $c → $got", got is Remind)
                got as Remind
                assertTrue("$h:$m at $c → ${got.at}", got.at.isAfter(now) && !got.at.isAfter(now.plusDays(1)))
                assertEquals(c % 12, got.at.hour % 12)
            }
        }
    }

    // ── the confirmation line ──

    @Test fun confirmationIsOneShortLine() {
        val us = Locale.US
        assertEquals("Reminder set for 5:00 PM: Call Sam.", ReminderText.confirm("Call Sam", wed(17), morning, us))
        assertEquals("Reminder set for 5:00 AM tomorrow: Call Sam.", ReminderText.confirm("Call Sam", nov(19, 5), evening, us))
        assertEquals("Reminder set for 9:00 AM Friday: Submit the form.", ReminderText.confirm("Submit the form", nov(20, 9), morning, us))
        assertEquals("Reminder set for 9:00 AM on Dec 3: Renew.", ReminderText.confirm("Renew", LocalDateTime.of(2026, 12, 3, 9, 0), morning, us))
    }
}
