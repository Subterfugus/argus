package dev.jarvis.app.offline

import dev.jarvis.app.net.ParkingSpot
import dev.jarvis.app.places.ParkingPlan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ParkingNavigateIntentTest {
    private fun p(s: String, name: String? = null) = IntentParser.parse(s, name = name)

    @Test
    fun whereDidIPark() {
        for (s in listOf("Where did I park?", "where did i park the car", "where's my car", "Argus, where is my car", "where i parked", "find my car", "where's my parking spot")) {
            assertEquals(s, PhoneIntent.ParkingWhere, p(s))
        }
    }

    @Test
    fun iParkedHere() {
        assertEquals(PhoneIntent.ParkHere(), p("I parked here"))
        assertEquals(PhoneIntent.ParkHere(), p("remember where I parked"))
        assertEquals(PhoneIntent.ParkHere(), p("save my parking spot"))
        assertEquals(PhoneIntent.ParkHere("on level 3"), p("I parked here on level 3"))
        assertEquals(PhoneIntent.ParkHere("by the blue door"), p("I've parked by the blue door"))
    }

    @Test
    fun navigate() {
        assertEquals(PhoneIntent.Navigate("home"), p("navigate home"))
        assertEquals(PhoneIntent.Navigate("the Airport"), p("Navigate to the Airport"))
        assertEquals(PhoneIntent.Navigate("Main Street"), p("directions to Main Street"))
        assertEquals(PhoneIntent.Navigate("the station", "walk"), p("walking directions to the station"))
        assertEquals(PhoneIntent.Navigate("the station", "walk"), p("get directions to the station on foot"))
        assertEquals(PhoneIntent.Navigate("Costco"), p("how do I get to Costco"))
        assertEquals(PhoneIntent.Navigate("home"), p("take me home"))
        assertEquals(PhoneIntent.Navigate("work"), p("take me to work"))
        // Still apps: "take me to" something else opens it.
        assertEquals(PhoneIntent.OpenApp("settings"), p("take me to settings"))
        assertTrue(p("where am i") is PhoneIntent.Location)
    }

    @Test
    fun theAssistantsOwnNameIsAWakeWord() {
        assertEquals(PhoneIntent.SetTimer(600), p("Friday, set a timer for ten minutes", name = "Friday"))
        assertEquals(PhoneIntent.Battery, p("battery level, Friday", name = "Friday"))
        assertEquals(PhoneIntent.SetTimer(600), p("Argus set a timer for ten minutes", name = "Friday"))
        assertTrue(p("Friday", name = "Friday") is PhoneIntent.Unknown)
    }

    @Test
    fun parkingSpotSaidAloud() {
        val now = 10_000_000L
        assertEquals("You parked 25 min ago at 12 High Street (level 3).", ParkingPlan.say(ParkingSpot(1.0, 2.0, at = now - 25 * 60_000, note = "level 3", address = "12 High Street"), now))
        assertEquals("You parked just now at 51.50000, -0.12000.", ParkingPlan.say(ParkingSpot(51.5, -0.12, at = now), now))
        assertTrue(ParkingPlan.say(null, now).startsWith("I don't have"))
    }
}
