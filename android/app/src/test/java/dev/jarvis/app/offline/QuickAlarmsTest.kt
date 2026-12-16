package dev.jarvis.app.offline

import dev.jarvis.app.alarms.AlarmLog
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickAlarmsTest {
    /** 22:50 on a Thursday, when the owner sets tomorrow's alarm. */
    private val night = LocalDateTime.of(2026, 12, 3, 22, 50)
    private val afternoon = LocalDateTime.of(2026, 12, 3, 14, 0)

    private fun m(s: String, now: LocalDateTime = night) = QuickAlarms.match(s, now)

    private val alarms = listOf(
        // said → hour, minute, label
        Triple("Set an alarm for 6:45", 6 to 45, null),
        Triple("set my alarm for 6:45 a.m.", 6 to 45, null),
        Triple("Set an alarm for 6:45 tomorrow", 6 to 45, null),
        Triple("alarm at 6:45 tomorrow morning", 6 to 45, null),
        Triple("Wake me up at 7", 7 to 0, null),
        Triple("wake me up at seven thirty", 7 to 30, null),
        Triple("Argus, wake me up at 6:45 tomorrow please", 6 to 45, null),
        Triple("Hey Argus set an alarm for 5pm", 17 to 0, null),
        Triple("set an alarm for half past six", 6 to 30, null),
        Triple("Set an alarm at 6 in the morning", 6 to 0, null),
        Triple("can you set an alarm for 7 o'clock", 7 to 0, null),
        Triple("set an alarm for 11 tonight", 23 to 0, null),
        Triple("alarm in 20 minutes", 23 to 10, null),
        Triple("set an alarm for 6:45 called gym", 6 to 45, "Gym"),
        Triple("set an alarm at 6:30 for work", 6 to 30, "Work"),
        Triple("Set an alarm for 6:45.", 6 to 45, null),
    )

    @Test fun alarmsTheOwnerSays() {
        for ((said, time, label) in alarms) {
            val r = m(said)
            assertTrue("$said → $r", r is PhoneIntent.SetAlarm)
            r as PhoneIntent.SetAlarm
            assertEquals(said, time, r.hour to r.minute)
            assertEquals(said, label, r.label)
        }
    }

    @Test fun timers() {
        val table = listOf(
            "timer for 10 minutes" to 600,
            "Set a timer for ten minutes" to 600,
            "set a 10 minute timer" to 600,
            "start a timer for an hour and a half" to 5400,
            "timer 1 hour and 30 minutes" to 5400,
            "set a timer for 30 seconds" to 30,
            "set a pasta timer for 12 minutes" to 720,
        )
        for ((said, secs) in table) {
            val r = m(said)
            assertTrue("$said → $r", r is PhoneIntent.SetTimer)
            assertEquals(said, secs, (r as PhoneIntent.SetTimer).seconds)
        }
        assertEquals("Pasta", (m("set a pasta timer for 12 minutes") as PhoneIntent.SetTimer).label)
    }

    @Test fun cancelsThatNameTheAlarm() {
        val r = m("cancel my 7am alarm")
        assertTrue("$r", r is PhoneIntent.CancelAlarm)
        assertEquals(7, (r as PhoneIntent.CancelAlarm).hour)
        val l = m("delete the alarm called gym")
        assertEquals("Gym", (l as PhoneIntent.CancelAlarm).label)
        assertTrue(m("turn off my 6:45 alarm") is PhoneIntent.CancelAlarm)
    }

    @Test fun everythingElseGoesToThePc() {
        val pc = listOf(
            // which alarm isn't said
            "cancel my alarm",
            "turn off the alarm",
            // a timer that may be the PC's
            "cancel the timer",
            // questions
            "what time is my alarm",
            "when is my next alarm",
            "how long is left on the timer",
            "why didn't my alarm go off",
            // a second request in the same breath
            "set an alarm for 7 and turn off the lights",
            "set an alarm for 6:45 to remind me to call mom",
            "set an alarm for 4 and tell me to take the bins out",
            // repeats and other days
            "set an alarm for 7 every weekday",
            "set an alarm for 7 on friday",
            "set an alarm for 6 tomorrow at the cabin",
            "wake me up at 7 on saturdays",
            // cut off
            "set my alarm for",
            "set an alarm",
            // not alarms
            "call me at 4 and tell me to",
            "remind me at 6:45 to leave",
            "turn on the lights",
            "turn on my 7am alarm",
            "what's the weather",
            "set a timer for 10 minutes at 5",
        )
        for (said in pc) assertNull(said, m(said))
    }

    @Test fun tomorrowHasToBeTomorrow() {
        // At 14:00 "6 tomorrow" (no am/pm) would ring at 18:00 today: the PC sorts that out.
        assertNull(m("set an alarm for 6 tomorrow", afternoon))
        assertTrue(m("set an alarm for 6am tomorrow", afternoon) is PhoneIntent.SetAlarm)
        // "Tonight" at 14:00 is today.
        assertTrue(m("set an alarm for 9 tonight", afternoon) is PhoneIntent.SetAlarm)
        // "Today" for a time already gone by isn't something the clock app can do.
        assertNull(m("set an alarm for 6am today", afternoon))
    }

    @Test fun daytimeAlarmWithoutAmPmGoesToThePc() {
        // At 14:00 a bare "6:30" is 6:30 pm to the parser; the PC (core quick.ts) asks which, as the guide says.
        assertNull(m("set an alarm for 6:30", afternoon))
        assertNull(m("alarm at 7", afternoon))
        // Said clearly, it's quick.
        assertEquals(18 to 30, (m("set an alarm for 6:30 pm", afternoon) as PhoneIntent.SetAlarm).let { it.hour to it.minute })
        assertEquals(6 to 30, (m("set an alarm for 6:30 am", afternoon) as PhoneIntent.SetAlarm).let { it.hour to it.minute })
        assertEquals(21 to 0, (m("set an alarm for 9 tonight", afternoon) as PhoneIntent.SetAlarm).let { it.hour to it.minute })
        assertEquals(18 to 30, (m("set an alarm for 18:30", afternoon) as PhoneIntent.SetAlarm).let { it.hour to it.minute })
        assertTrue(m("alarm in 20 minutes", afternoon) is PhoneIntent.SetAlarm)
        assertEquals(7 to 0, (m("wake me up at 7", afternoon) as PhoneIntent.SetAlarm).let { it.hour to it.minute })
        // At night the next 6:30 is the morning one.
        assertEquals(6 to 30, (m("set an alarm for 6:30") as PhoneIntent.SetAlarm).let { it.hour to it.minute })
    }

    @Test fun shortLines() {
        assertEquals("Alarm set for 6:45 AM.", QuickAlarms.alarmSet(6, 45, null))
        assertEquals("“Gym” alarm set for 6:45 AM.", QuickAlarms.alarmSet(6, 45, "Gym"))
        assertEquals("Alarm set for 18:05.", QuickAlarms.alarmSet(18, 5, null, h24 = true))
        assertEquals("Alarm set for 12:00 AM.", QuickAlarms.alarmSet(0, 0, null))
        assertEquals("Timer, 10 minutes.", QuickAlarms.timerSet(600, null))
        assertEquals("Pasta timer, 1 hour 30 minutes.", QuickAlarms.timerSet(5400, "Pasta"))
    }

    @Test fun sameTimeTwiceIsRefusedOnce() {
        val zone: ZoneId = ZoneOffset.UTC
        val sixFortyFive = LocalDateTime.of(2026, 12, 4, 6, 45).toInstant(ZoneOffset.UTC).toEpochMilli()
        val known = listOf(AlarmLog.Upcoming(AlarmLog.ALARM, sixFortyFive, null))
        val now = LocalDateTime.of(2026, 12, 3, 22, 50).toInstant(ZoneOffset.UTC).toEpochMilli()
        assertTrue(QuickAlarms.isDuplicate(6, 45, known, zone, null, now))
        assertFalse(QuickAlarms.isDuplicate(6, 30, known, zone, null, now))
        // Said again within 15 minutes: meant.
        val told = QuickAlarms.Refused(6, 45, now)
        assertFalse(QuickAlarms.isDuplicate(6, 45, known, zone, told, now + 60_000))
        assertTrue(QuickAlarms.isDuplicate(6, 45, known, zone, told, now + QuickAlarms.AGAIN_MS + 1))
        // A refusal about another time doesn't count.
        assertTrue(QuickAlarms.isDuplicate(6, 45, known, zone, QuickAlarms.Refused(7, 0, now), now + 60_000))
        // A timer ending then isn't an alarm.
        assertFalse(QuickAlarms.isDuplicate(6, 45, listOf(AlarmLog.Upcoming(AlarmLog.TIMER, sixFortyFive, null)), zone, null, now))
    }

    @Test fun turningAnAlarmOffNeverSetsOne() {
        // "Turn … off" round the alarm: a cancel (it used to set an alarm at that time).
        val off = m("turn my 7am alarm off")
        assertTrue("$off", off is PhoneIntent.CancelAlarm)
        assertEquals(7, (off as PhoneIntent.CancelAlarm).hour)
        assertTrue(IntentParser.parse("switch my 6:45 alarm off", night) is PhoneIntent.CancelAlarm)
        assertEquals(PhoneIntent.CancelTimer, IntentParser.parse("switch the timer off", night))
        // Not something the phone can read for sure: the PC, never a new alarm.
        for (said in listOf("turn the alarm off at 7", "alarm off at 7", "set the alarm to off at 7", "stop the alarm at 7", "cancel timer for 10 minutes")) {
            val r = m(said)
            assertTrue("$said → $r", r == null || r is PhoneIntent.CancelAlarm || r is PhoneIntent.CancelTimer)
        }
    }

    @Test fun aTimerGivenAClockTimeGoesToThePc() {
        // The parser read these as 7 minutes.
        for (said in listOf("set a timer for 7:30", "set a timer for 7 am", "timer for 7 p.m.", "set a timer for 7 o'clock", "timer till noon")) {
            assertNull(said, m(said))
        }
        assertEquals(5400, (m("set a timer for 1.5 hours") as PhoneIntent.SetTimer).seconds)
        assertEquals(600, (m("set a timer for 10 m") as PhoneIntent.SetTimer).seconds)
    }

    @Test fun aLengthReadInPartGoesToThePc() {
        // Review 1.19 #2: the phone used to add up what it could read ("an hour fifteen" = 1 hour).
        for (said in listOf(
            "set a timer for an hour fifteen", "timer for a minute thirty", "set a timer for 10 minutes 3",
            "set a timer for 1 day and 2 hours", "set a timer for 2 weeks", "timer for 10",
        )) {
            assertNull(said, m(said))
        }
        assertEquals(5400, (m("set a timer for 1h30m") as PhoneIntent.SetTimer).seconds)
        assertEquals(330, (m("timer 5m30s") as PhoneIntent.SetTimer).seconds)
        assertEquals(1500, (m("set a timer for twenty five minutes") as PhoneIntent.SetTimer).seconds)
        assertNull(m("wake me up in an hour fifteen"))
    }

    /**
     * One table with the PC (core/test/quick-commands.test.ts, "phone and PC agree"): what the phone sets itself, and
     * the rest goes to the PC. Where both take a length they read the same one; "a couple" is 2 and "a few" 3 on both.
     */
    @Test fun phoneAndPcAgree() {
        val wedTen = LocalDateTime.of(2026, 12, 2, 10, 0)
        val rows = listOf(
            "set a timer for 10 minutes" to "timer 600",
            "Set a timer for 10 minutes." to "timer 600",
            "hey argus set a timer for 10 minutes thanks" to "timer 600",
            "timer 5 min" to "timer 300",
            "timer for 1h30m" to "timer 5400",
            "timer for 1 hour and 30 minutes" to "timer 5400",
            "timer for an hour and a half" to "timer 5400",
            "timer for twenty five minutes" to "timer 1500",
            "timer for 1.5 hours" to "timer 5400",
            "timer for half an hour" to "timer 1800",
            "timer for a couple of minutes" to "timer 120",
            "timer for a couple minutes" to "timer 120",
            "timer for a few minutes" to "timer 180",
            "timer for a quarter of an hour" to "timer 900",
            "timer for an hour and a quarter" to "timer 4500",
            "timer for 90 seconds" to "timer 90",
            "timer for 5m30s" to "timer 330",
            "timer for 10 minutes 30 seconds" to "timer 630",
            "set a timer for 2 and a half minutes" to "timer 150",
            "10 minute timer" to "timer 600",
            "count down 5 minutes" to "timer 300",
            "timer for 10" to "pc",
            "timer for 1:30" to "pc",
            "timer for an hour fifteen" to "pc",
            "timer for 10 minutes and 5" to "pc",
            "timer for about 10 minutes" to "pc",
            "timer for 1 1/2 hours" to "pc",
            "timer for 2 weeks" to "pc",
            "timer for 2 days" to "pc",
            "set an alarm for 6:45 am" to "alarm 6:45",
            "set an alarm for 6:45 a.m." to "alarm 6:45",
            "Set an alarm for 6:45 AM." to "alarm 6:45",
            "set an alarm for 7 am tomorrow" to "alarm 7:0",
            "set an alarm for 6:45 pm" to "alarm 18:45",
            "set an alarm for 7 tonight" to "alarm 19:0",
            "set an alarm in an hour and a half" to "alarm 11:30",
            "alarm for 6:30" to "pc",
            "set an alarm for half past 6" to "pc",
            "set an alarm for 6:45 every day" to "pc",
            "set an alarm for 6:45 and turn off the lights" to "pc",
            "remind me at 4 to take out the trash" to "pc",
            "remind me in an hour and a quarter to call Sam" to "pc",
            "call me at 4 and tell me to stretch" to "pc",
        )
        for ((said, want) in rows) {
            val got = when (val i = m(said, wedTen)) {
                is PhoneIntent.SetTimer -> "timer ${i.seconds}"
                is PhoneIntent.SetAlarm -> "alarm ${i.hour}:${i.minute}"
                null -> "pc"
                else -> i.toString()
            }
            assertEquals(said, want, got)
        }
        // Offline the phone answers reminders itself: the lengths the PC now reads whole are read whole here too.
        assertEquals(PhoneIntent.Remind(wedTen.plusMinutes(75), "Call Sam"), IntentParser.parse("remind me in an hour and a quarter to call Sam", wedTen))
        assertEquals(PhoneIntent.Remind(wedTen.plusMinutes(15), "Call Sam"), IntentParser.parse("remind me in a quarter of an hour to call Sam", wedTen))
        assertEquals(PhoneIntent.Remind(wedTen.plusMinutes(90), "Call Sam"), IntentParser.parse("remind me in 1 1/2 hours to call Sam", wedTen))
        assertEquals(PhoneIntent.SetTimer(5400), IntentParser.parse("timer for 1 1/2 hours", wedTen))
        assertEquals(2700, IntentParser.durationSeconds("3 quarters of an hour"))
        assertEquals(8100, IntentParser.durationSeconds("2 hours and a quarter"))
        // A half or a quarter left over is never dropped.
        assertEquals(null, IntentParser.durationSeconds("10 minutes and a quarter"))
    }

    @Test fun relativeAlarmsAreWithinADay() {
        // Under a minute could land on the minute just gone (the clock app would ring tomorrow); 24 hours or more
        // would ring on the wrong day.
        assertNull(m("wake me up in 30 seconds"))
        assertNull(m("set an alarm in 25 hours"))
        assertNull(m("set an alarm 24 hours from now"))
        val r = m("set an alarm in 1 minute") as PhoneIntent.SetAlarm
        assertEquals(22 to 51, r.hour to r.minute)
        assertTrue(m("wake me up in 8 hours") is PhoneIntent.SetAlarm)
    }

    @Test fun whenItRingsIsNotItsName() {
        val t = m("set an alarm for 6 for tomorrow") as PhoneIntent.SetAlarm
        assertEquals(6 to 0, t.hour to t.minute)
        assertNull(t.label)
        val mo = m("set an alarm for 7 for the morning") as PhoneIntent.SetAlarm
        assertEquals(7 to 0, mo.hour to mo.minute)
        assertNull(mo.label)
        assertEquals("Work", (m("set an alarm at 6:30 for work") as PhoneIntent.SetAlarm).label)
    }

    @Test fun anHourWithoutAmOrPmIsTheNextTimeTheClockShowsIt() {
        // At 20:00 "alarm for 7" is 7 tomorrow morning (the clock app rings at the next 07:00); at 18:30 the next 7 is
        // 7 tonight, which may not be what was meant, so the PC checks (partOfDayOk, as core quick.ts does).
        val eight = LocalDateTime.of(2026, 12, 3, 20, 0)
        assertEquals(7, (m("set an alarm for 7", eight) as PhoneIntent.SetAlarm).hour)
        assertNull(m("set an alarm for 7", LocalDateTime.of(2026, 12, 3, 18, 30)))
        assertEquals(19, (m("set an alarm for 7 pm", LocalDateTime.of(2026, 12, 3, 18, 30)) as PhoneIntent.SetAlarm).hour)
        // A wake-up is the morning whatever the hour now.
        assertEquals(7, (m("wake me up at 7", LocalDateTime.of(2026, 12, 3, 6, 0)) as PhoneIntent.SetAlarm).hour)
        assertEquals(0, (m("set an alarm for midnight", eight) as PhoneIntent.SetAlarm).hour)
        assertEquals(12, (m("set an alarm for noon", eight) as PhoneIntent.SetAlarm).hour)
        assertEquals(0, (m("set an alarm for 12 am", eight) as PhoneIntent.SetAlarm).hour)
        assertEquals(12, (m("set an alarm for 12 pm", eight) as PhoneIntent.SetAlarm).hour)
    }

    @Test fun minutesAreNotATwentyFourHourClock() {
        // "6:15" said at 10 am rings at 18:15: the "15" of the minutes isn't a 24-hour hour, so the PC asks.
        val ten = LocalDateTime.of(2026, 12, 3, 10, 0)
        assertNull(m("set an alarm for 6:15", ten))
        assertNull(m("set an alarm for 7:20", LocalDateTime.of(2026, 12, 3, 18, 30)))
        // Real 24-hour times still go on the phone.
        assertEquals(18, (m("set an alarm for 18:15", ten) as PhoneIntent.SetAlarm).hour)
        assertEquals(6, (m("set an alarm for 6:15", night) as PhoneIntent.SetAlarm).hour)
    }

    @Test fun twoRequestsJoinedByAndAGoToThePc() {
        // "and a" is only "an hour and a half"; "…and a timer for 10 minutes" is a second request.
        assertNull(m("set an alarm for 7 and a timer for 10 minutes"))
        assertNull(m("set a timer for 10 minutes and an alarm for 7"))
        assertNull(m("set a timer for 5 minutes and a timer for 10 minutes"))
        assertEquals(5400, (m("start a timer for an hour and a half") as PhoneIntent.SetTimer).seconds)
        assertEquals(90, (m("set a timer for a minute and a half") as PhoneIntent.SetTimer).seconds)
        // Two alarms at once go to the PC too; "and 30 minutes" is still a length.
        assertNull(m("set alarms for 6:30 and 7"))
        assertNull(m("set an alarm for 6 and 7"))
        assertEquals(5400, (m("timer 1 hour and 30 minutes") as PhoneIntent.SetTimer).seconds)
    }

    /** The app's name, new or old ("Jarvis" is still said out of habit), first or last: the phone still sets it. */
    @Test fun eitherNameFirstOrLast() {
        for (n in listOf("Argus", "argus", "Jarvis", "jarvis")) {
            for (s in listOf("$n, set an alarm for 6:45 am", "hey $n set an alarm for 6:45 am", "set an alarm for 6:45 am, $n", "set an alarm for 6:45 am $n please")) {
                assertEquals(s, PhoneIntent.SetAlarm(6, 45), m(s))
            }
            for (s in listOf("$n set a timer for 10 minutes", "set a timer for 10 minutes $n", "set a timer for 10 minutes, thanks $n")) {
                assertEquals(s, 600, (m(s) as PhoneIntent.SetTimer).seconds)
            }
        }
        // A persona's own name works the same way, and the app's names still do beside it.
        assertEquals(PhoneIntent.SetAlarm(6, 45), QuickAlarms.match("Friday, set an alarm for 6:45 am", night, "Friday"))
        assertEquals(PhoneIntent.SetAlarm(6, 45), QuickAlarms.match("Jarvis, set an alarm for 6:45 am", night, "Friday"))
    }
}
