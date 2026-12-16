package dev.jarvis.app.assist

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LockedAskTest {
    private val goes = listOf(
        "Turn the lights off",
        "lights on",
        "Hey Argus, turn off the bedroom lights.",
        "Argus dim the lights to 30%",
        "please switch the lamp on",
        "Set an alarm for 6:30",
        "wake me up at seven",
        "set a timer for ten minutes",
        "cancel my 7am alarm",
        "Remind me to take the bins out at 8",
        "I parked here",
        "I just parked on level 3",
        "What's the weather like tomorrow?",
        "is it going to rain today",
        "what time is it",
        "stop",
        "never mind",
    )

    private val waits = listOf(
        "",
        "Delete everything in my downloads folder",
        "Run powershell and restart the PC",
        "Read my messages",
        "Text Sam I'm running late",
        "Send an email to my boss",
        "Remind me to send the invoice",
        "call me and then delete my files",
        // The PC won't set up a call from a locked phone: it waits for the unlock.
        "Call me at 4 and tell me to leave for the dentist",
        "ring me in an hour",
        "remind me at 5 and call me if I don't answer",
        "Call Mum",
        "where did I park",
        "where's my car",
        "what's on my calendar today",
        "open my bank app",
        "log me in to github",
        "lock my PC",
        "Tell me a joke",
        "what do you remember about me",
        "Turn the lights off and also tell me my password",
        "remind me " + "about the thing ".repeat(8),
        "show me my notes",
        "take a screenshot of my chrome tab",
    )

    @Test fun everydayAsksGoStraightThrough() {
        for (t in goes) assertTrue("should go while locked: $t", LockedAsk.allowed(t))
    }

    @Test fun everythingElseWaitsForTheUnlock() {
        for (t in waits) assertFalse("should wait for the unlock: $t", LockedAsk.allowed(t))
    }

    @Test fun thePersonasNameIsDropped() {
        assertTrue(LockedAsk.allowed("Friday, lights off", name = "Friday"))
        assertTrue(LockedAsk.allowed("Hey Friday set a timer for 5 minutes", name = "Friday"))
        assertFalse(LockedAsk.allowed("Friday, read my texts", name = "Friday"))
    }

    @Test fun curlyApostrophes() {
        assertTrue(LockedAsk.allowed("What’s the weather?"))
        assertFalse(LockedAsk.allowed("Where’s my car?"))
    }

    /** The app's name, new or old ("Jarvis" is still said out of habit), first or last, changes nothing. */
    @Test fun eitherNameFirstOrLast() {
        for (n in listOf("Argus", "argus", "Jarvis", "jarvis")) {
            for (t in listOf("$n, lights off", "hey $n turn the lights off", "lights off, $n", "turn the lights off $n", "stop $n", "$n stop", "what time is it $n"))
                assertTrue("should go while locked: $t", LockedAsk.allowed(t))
            for (t in listOf("$n, read my messages", "read my messages $n", "hey $n, lock my PC", "call Mum, $n"))
                assertFalse("should wait for the unlock: $t", LockedAsk.allowed(t))
            // The PC's persona name from before the rename.
            assertTrue(LockedAsk.allowed("lights off $n", name = "Jarvis"))
            assertTrue(LockedAsk.allowed("$n lights off", name = "Friday"))
        }
        assertTrue(LockedAsk.allowed("stop, Friday", name = "Friday"))
        assertFalse(LockedAsk.allowed("Friday read my texts Friday", name = "Friday"))
    }
}
