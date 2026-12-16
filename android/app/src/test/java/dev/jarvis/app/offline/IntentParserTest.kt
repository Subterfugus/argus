package dev.jarvis.app.offline

import dev.jarvis.app.offline.PhoneIntent.Battery
import dev.jarvis.app.offline.PhoneIntent.Call
import dev.jarvis.app.offline.PhoneIntent.CancelAlarm
import dev.jarvis.app.offline.PhoneIntent.CancelTimer
import dev.jarvis.app.offline.PhoneIntent.Clarify
import dev.jarvis.app.offline.PhoneIntent.DateToday
import dev.jarvis.app.offline.PhoneIntent.Dnd
import dev.jarvis.app.offline.PhoneIntent.FindPhone
import dev.jarvis.app.offline.PhoneIntent.Flashlight
import dev.jarvis.app.offline.PhoneIntent.Location
import dev.jarvis.app.offline.PhoneIntent.Media
import dev.jarvis.app.offline.PhoneIntent.Notifications
import dev.jarvis.app.offline.PhoneIntent.OpenApp
import dev.jarvis.app.offline.PhoneIntent.SetAlarm
import dev.jarvis.app.offline.PhoneIntent.SetTimer
import dev.jarvis.app.offline.PhoneIntent.Text
import dev.jarvis.app.offline.PhoneIntent.TimeNow
import dev.jarvis.app.offline.PhoneIntent.Unknown
import java.time.LocalDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class IntentParserTest {
    private val night = LocalDateTime.of(2026, 11, 18, 22, 0)
    private val morning = LocalDateTime.of(2026, 11, 18, 10, 0)

    private fun p(s: String, now: LocalDateTime = night) = IntentParser.parse(s, now)

    private fun assertTimer(input: String, seconds: Int, label: String? = null) {
        val r = p(input)
        assertTrue("$input → $r", r is SetTimer)
        r as SetTimer
        assertEquals(input, seconds, r.seconds)
        if (label != null) assertEquals(input, label, r.label)
    }

    private fun assertAlarm(input: String, hour: Int, minute: Int, now: LocalDateTime = night, label: String? = null) {
        val r = p(input, now)
        assertTrue("$input → $r", r is SetAlarm)
        r as SetAlarm
        assertEquals("$input hour", hour, r.hour)
        assertEquals("$input minute", minute, r.minute)
        if (label != null) assertEquals(input, label, r.label)
    }

    // ── Timers ──

    @Test fun timerBasics() {
        assertTimer("set a timer for 10 minutes", 600)
        assertTimer("Set a timer for ten minutes.", 600)
        assertTimer("Hey Argus, set a timer for ten minutes please", 600)
        assertTimer("timer 5 minutes", 300)
        assertTimer("10 minute timer", 600)
        assertTimer("start a 90 second timer", 90)
        assertTimer("set a 1 minute timer", 60)
        assertTimer("could you set a timer for 3 mins", 180)
        assertTimer("set a timer for 45 seconds", 45)
        assertTimer("set timer 25 min", 1500)
    }

    @Test fun timerCompoundDurations() {
        assertTimer("set a timer for an hour and a half", 5400)
        assertTimer("set a timer for half an hour", 1800)
        assertTimer("set a timer for 1 hour 20 minutes", 4800)
        assertTimer("set a timer for one hour and twenty minutes", 4800)
        assertTimer("set a timer for two and a half minutes", 150)
        assertTimer("set a timer for 1.5 hours", 5400)
        assertTimer("set a timer for a minute and a half", 90)
        assertTimer("set a timer for twenty-five minutes", 1500)
        assertTimer("set a timer for a quarter of an hour", 900)
        assertTimer("set a timer for a couple of minutes", 120)
        assertTimer("set a timer for an hour", 3600)
        assertTimer("timer for 1h30", 5400)
        assertTimer("set a timer for 10", 600)
    }

    @Test fun timerLabels() {
        assertTimer("set a pasta timer for 8 minutes", 480, "Pasta")
        assertTimer("set a timer for 10 minutes for the eggs", 600, "Eggs")
        assertTimer("set a timer for 20 minutes called laundry", 1200, "Laundry")
        assertTimer("set a timer for 5 minutes to check the oven", 300, "Check the oven")
        assertEquals(null, (p("set a timer for 10 minutes") as SetTimer).label)
    }

    @Test fun timerLengthsAreReadWholeOrAskedFor() {
        // Review 1.19 #2, as on the PC: every part of the length, or none.
        assertTimer("set a timer for 1h30m", 5400)
        assertTimer("timer 5m30s", 330)
        assertTimer("set a timer for twenty five minutes", 1500)
        assertTimer("set a timer for 1.5 hours", 5400)
        assertTimer("set a timer for 1 hour, 2 minutes and 3 seconds", 3723)
        assertTimer("set a timer for a day", 86_400)
        // Summed in part before: 2 hours, 1 minute, 1 hour, 10 minutes, 2 and 1 minutes, 15 minutes.
        for (said in listOf(
            "set a timer for 1 day and 2 hours", "set a timer for a minute thirty", "set a timer for an hour fifteen",
            "set a timer for 10 minutes 3", "set a timer for 2 weeks", "set a timer for 1:30", "set a timer for 2 months",
            "set a timer for 1 week and 2 hours", "timer for 10 minutes for pasta and 5 minutes for eggs",
        )) {
            assertTrue("$said → ${p(said)}", p(said) is Clarify)
        }
    }

    @Test fun timerMissingDuration() {
        assertTrue(p("start a timer") is Clarify)
        assertTrue(p("set a timer") is Clarify)
    }

    @Test fun cancelTimer() {
        assertEquals(CancelTimer, p("cancel the timer"))
        assertEquals(CancelTimer, p("stop my timer"))
        assertEquals(CancelTimer, p("dismiss the timer"))
        assertEquals(CancelTimer, p("turn off the timer"))
    }

    // ── Alarms ──

    @Test fun alarmExplicitTimes() {
        assertAlarm("wake me up at 6:30", 6, 30)
        assertAlarm("wake me up at six thirty", 6, 30)
        assertAlarm("set an alarm for 7 pm", 19, 0)
        assertAlarm("set an alarm for 7:45 tomorrow morning", 7, 45)
        assertAlarm("set an alarm for 21:15", 21, 15)
        assertAlarm("set an alarm for 6 a.m.", 6, 0)
        assertAlarm("set an alarm for 6am", 6, 0)
        assertAlarm("alarm at 5.15 pm", 17, 15)
        assertAlarm("set an alarm for noon", 12, 0)
        assertAlarm("set an alarm for midnight", 0, 0)
        assertAlarm("wake me at 7 o'clock", 7, 0)
        assertAlarm("set an alarm for 630", 6, 30)
        assertAlarm("wake me up at six oh five", 6, 5)
    }

    @Test fun alarmPhrasedTimes() {
        assertAlarm("set an alarm for quarter to eight in the morning", 7, 45)
        assertAlarm("set an alarm for quarter past seven in the evening", 19, 15)
        assertAlarm("set an alarm for half past six tonight", 18, 30)
        assertAlarm("set an alarm for 10 at night", 22, 0)
        assertAlarm("set an alarm for 2 at night", 2, 0)
    }

    @Test fun alarmNextOccurrenceWhenAmbiguous() {
        // At 22:00, "6:30" means tomorrow morning.
        assertAlarm("alarm at half past six", 6, 30, now = night)
        // At 10:00, "6:30" means this evening.
        assertAlarm("alarm at half past six", 18, 30, now = morning)
        // "wake me" implies morning even at 10:00.
        assertAlarm("wake me up at 6:30", 6, 30, now = morning)
    }

    @Test fun alarmRelative() {
        assertAlarm("wake me up in 8 hours", 6, 0, now = night)
        assertAlarm("set an alarm for 20 minutes from now", 22, 20, now = night)
        assertAlarm("wake me in half an hour", 22, 30, now = night)
    }

    @Test fun alarmLabels() {
        assertAlarm("set an alarm for 7 to go to the gym", 7, 0, now = night, label = "Go to the gym")
        assertAlarm("set an alarm for 6:30 called flight", 6, 30, now = night, label = "Flight")
    }

    @Test fun alarmMisc() {
        assertTrue(p("set an alarm") is Clarify)
        assertEquals(CancelAlarm(), p("cancel my alarm"))
        assertEquals(CancelAlarm(), p("turn off the alarm"))
        assertTrue(p("what alarms do I have") is Unknown)
    }

    // ── Calls ──

    @Test fun calls() {
        assertEquals(Call("mom"), p("call mom"))
        assertEquals(Call("Mom"), p("Call Mom on speaker"))
        assertEquals(Call("mom"), p("call my mom"))
        assertEquals(Call("dad"), p("give dad a call"))
        assertEquals(Call("Alex Smith"), p("Please call Alex Smith"))
        assertEquals(Call("555 123 4567"), p("phone 555 123 4567"))
        assertEquals(Call("Sarah"), p("ring Sarah"))
        assertEquals(Call("John"), p("call John on his mobile"))
        assertEquals(Call("the office"), p("dial the office"))
        assertEquals(Call("Mum"), p("make a call to Mum"))
    }

    @Test fun callExclusions() {
        assertTrue(p("call me an uber") is Unknown)
        // A reminder with no time: asks when (offline reminders), never a call.
        assertEquals(Clarify("When should I remind you?"), p("remind me to call mom"))
    }

    // ── SMS ──

    @Test fun textBareSplitsAndKeepsCasing() {
        val r = p("text Alex I'm running late") as Text
        assertEquals("Alex", r.who)
        assertEquals("I'm running late", r.body)
        assertTrue(r.alternatives.contains("Alex I'm" to "Running late"))
    }

    @Test fun textDelimited() {
        assertEquals(Text("Sarah", "See you at 8"), p("send a text to Sarah saying see you at 8"))
        assertEquals(Text("Mom", "I landed"), p("send Mom a message saying I landed"))
        assertEquals(Text("John", "On my way"), p("message John: on my way"))
        assertEquals(Text("Alex", "I'll be there in ten minutes"), p("tell Alex that I'll be there in ten minutes"))
        assertEquals(Text("mom", "I'm home"), p("let my mom know I'm home"))
        assertEquals(Text("Jamie", "Dinner's ready"), p("text Jamie saying dinner's ready"))
        assertEquals(Text("Dad", "Call me when you can"), p("text Dad, call me when you can"))
    }

    @Test fun textBeatsKeywordRules() {
        val r = p("text mom my battery is dying") as Text
        assertEquals("mom", r.who)
        assertEquals("My battery is dying", r.body)
    }

    @Test fun textMissingBody() {
        assertTrue(p("text mom") is Clarify)
        assertTrue(p("tell me a joke") is Unknown)
    }

    // ── Apps ──

    @Test fun openApp() {
        assertEquals(OpenApp("spotify"), p("open spotify"))
        assertEquals(OpenApp("camera"), p("launch the camera app"))
        assertEquals(OpenApp("Google Maps"), p("Open Google Maps"))
        assertEquals(OpenApp("YouTube"), p("Argus, open up YouTube please"))
        assertEquals(OpenApp("settings"), p("go to settings"))
        assertTrue(p("open") is Clarify)
    }

    // ── Device controls ──

    @Test fun flashlight() {
        assertEquals(Flashlight(true), p("turn on the flashlight"))
        assertEquals(Flashlight(false), p("turn the flashlight off"))
        assertEquals(Flashlight(null), p("flashlight"))
        assertEquals(Flashlight(null), p("toggle the torch"))
        assertEquals(Flashlight(true), p("torch on"))
        assertEquals(Flashlight(false), p("switch off the flash light"))
        assertEquals(Flashlight(true), p("lumos"))
        assertEquals(Flashlight(false), p("nox"))
    }

    @Test fun battery() {
        assertEquals(Battery, p("what's my battery"))
        assertEquals(Battery, p("how much battery do I have"))
        assertEquals(Battery, p("battery level"))
        assertEquals(Battery, p("phone battery"))
        assertEquals(Battery, p("is my phone charging"))
    }

    @Test fun dnd() {
        assertEquals(Dnd(true), p("turn on do not disturb"))
        assertEquals(Dnd(false), p("turn off dnd"))
        assertEquals(Dnd(false), p("disable do not disturb"))
        assertEquals(Dnd(true), p("silence my phone"))
        assertEquals(Dnd(true), p("don't disturb me"))
    }

    @Test fun media() {
        assertEquals(Media(MediaAction.PAUSE), p("pause the music"))
        assertEquals(Media(MediaAction.PAUSE), p("stop"))
        assertEquals(Media(MediaAction.PLAY), p("play"))
        assertEquals(Media(MediaAction.PLAY), p("resume the music"))
        assertEquals(Media(MediaAction.NEXT), p("next song"))
        assertEquals(Media(MediaAction.NEXT), p("skip"))
        assertEquals(Media(MediaAction.NEXT), p("skip this song"))
        assertEquals(Media(MediaAction.PREVIOUS), p("previous track"))
        assertEquals(Media(MediaAction.VOLUME_UP), p("turn the volume up"))
        assertEquals(Media(MediaAction.VOLUME_DOWN), p("make it quieter"))
        assertEquals(Media(MediaAction.MUTE), p("mute"))
    }

    @Test fun misc() {
        assertEquals(FindPhone, p("where's my phone"))
        assertEquals(FindPhone, p("ring my phone"))
        assertEquals(FindPhone, p("find my phone"))
        assertEquals(PhoneIntent.StopFinding, p("stop ringing"))
        assertEquals(PhoneIntent.StopFinding, p("Argus, stop the ringing"))
        assertEquals(PhoneIntent.StopFinding, p("ok I found it"))
        assertEquals(PhoneIntent.StopFinding, p("found my phone"))
        assertEquals(PhoneIntent.StopFinding, p("stop my phone ringing"))
        assertEquals(Notifications, p("read my notifications"))
        assertEquals(Notifications, p("what did I miss"))
        assertEquals(Location, p("where am I"))
        assertEquals(TimeNow, p("what time is it"))
        assertEquals(DateToday, p("what's the date today"))
        assertEquals(DateToday, p("what day is it"))
    }

    @Test fun unknownFallsThrough() {
        listOf(
            "what's the weather like",
            "tell me about black holes",
            "summarize my emails",
            "what's the capital of France",
            "",
            "jarvis",
        ).forEach { assertTrue("$it → ${p(it)}", p(it) is Unknown) }
    }

    // ── Helpers ──

    @Test fun numerize() {
        assertEquals("25 minutes", IntentParser.numerize("twenty five minutes"))
        assertEquals("6 30", IntentParser.numerize("six thirty"))
        assertEquals("120", IntentParser.numerize("one hundred and twenty"))
        assertEquals("21", IntentParser.numerize("twenty-one"))
        assertEquals("set a timer", IntentParser.numerize("set a timer"))
    }

    @Test fun duration() {
        assertEquals(600, IntentParser.durationSeconds("10 minutes"))
        assertEquals(3723, IntentParser.durationSeconds("1 hour 2 minutes 3 seconds"))
        assertEquals(null, IntentParser.durationSeconds("no time here"))
        assertEquals(93_600, IntentParser.durationSeconds("1 day and 2 hours"))
        assertEquals(5400, IntentParser.durationSeconds("for 1 hours 30 minutes for the eggs"))
        assertEquals(null, IntentParser.durationSeconds("1 hour 15"))
        assertEquals(null, IntentParser.durationSeconds("6 30 minutes"))
        assertEquals(null, IntentParser.durationSeconds("1 week and 2 hours"))
        assertEquals(null, IntentParser.durationSeconds("10 minutes for pasta and 5 minutes for eggs"))
    }

    /** The app's name, new or old ("Jarvis" is still said out of habit), first or last. */
    @Test fun eitherNameFirstOrLast() {
        for (n in listOf("Argus", "argus", "Jarvis", "jarvis")) {
            assertTimer("$n, set a timer for ten minutes", 600)
            assertTimer("hey $n set a timer for ten minutes", 600)
            assertTimer("set a timer for ten minutes, $n", 600)
            assertTimer("set a timer for ten minutes please $n", 600)
            assertAlarm("$n set an alarm for 6:45 am", 6, 45)
            assertAlarm("set an alarm for 6:45 am $n", 6, 45)
            assertEquals(n, PhoneIntent.Battery, p("battery level, $n"))
            assertTrue(n, p(n) is Unknown)
            assertTrue(n, p("$n.") is Unknown)
        }
        // With a persona's own name, the app's names are still taken off.
        assertEquals(SetTimer(600), IntentParser.parse("Argus, set a timer for ten minutes", night, name = "Friday"))
        assertEquals(SetTimer(600), IntentParser.parse("set a timer for ten minutes, Jarvis", night, name = "Friday"))
        // A PC from before the rename still calls it Jarvis.
        assertEquals(SetTimer(600), IntentParser.parse("Jarvis, set a timer for ten minutes", night, name = "Jarvis"))
    }
}

class FuzzyTest {
    @Test fun scoring() {
        assertEquals(1.0, Fuzzy.score("Spotify", "spotify"), 0.0001)
        assertTrue(Fuzzy.score("maps", "Google Maps") >= 0.85)
        assertTrue(Fuzzy.score("youtube", "YouTube Music") > Fuzzy.score("youtube", "Music"))
        assertTrue(Fuzzy.score("spotfy", "Spotify") > 0.6)
        assertTrue(Fuzzy.score("whatsapp", "WhatsApp") > 0.95)
        assertTrue(Fuzzy.score("calculator", "Clock") < 0.6)
        assertTrue(Fuzzy.score("José", "Jose") > 0.95)
    }

    @Test fun best() {
        val apps = listOf("Calendar", "Camera", "Chrome", "Clock", "Spotify", "Google Maps", "YouTube", "YouTube Music")
        assertEquals("Camera", Fuzzy.best("camera", apps) { it }?.first)
        assertEquals("YouTube", Fuzzy.best("youtube", apps) { it }?.first)
        assertEquals("Google Maps", Fuzzy.best("maps", apps) { it }?.first)
        assertEquals("Spotify", Fuzzy.best("spotifi", apps) { it }?.first)
        assertEquals(null, Fuzzy.best("banking", apps) { it })
    }
}
