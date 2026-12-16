package dev.jarvis.app.service

import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SnoozeChoicesTest {
    private val zone = ZoneId.of("Europe/London")
    private fun at(d: Int, h: Int, mi: Int = 0) = ZonedDateTime.of(2026, 11, d, h, mi, 0, 0, zone).toInstant().toEpochMilli()

    @Test
    fun threeChoicesAtMost() {
        val c = SnoozeChoices.choices(at(20, 20), zone)
        assertEquals(3, c.size)
        assertEquals(listOf("10 min", "1 hour", "Tomorrow"), c.map { it.label })
        assertEquals(at(21, 9), c[2].at)
    }

    @Test
    fun earlyMorningOffersNineToday() {
        val c = SnoozeChoices.choices(at(20, 1), zone)
        assertEquals("9 am", c[2].label)
        assertEquals(at(20, 9), c[2].at)
    }

    @Test
    fun justBeforeNineThereIsNoMorningWithinTheDay() {
        // 7:30: today's 9:00 is too close and tomorrow's is past the PC's 24 h limit.
        val c = SnoozeChoices.choices(at(20, 7, 30), zone)
        assertEquals("3 hours", c[2].label)
        assertEquals(180, c[2].minutes)
    }

    @Test
    fun resolveUsesExactTimeAndRoundsUp() {
        val r = SnoozeChoices.resolve(0, at(21, 9), at(20, 20, 0) + 30_000, zone)
        assertEquals(at(21, 9), r.at)
        assertEquals(13 * 60, r.minutes)
        val ten = SnoozeChoices.resolve(10, 0, at(20, 20), zone)
        assertEquals(10, ten.minutes)
        assertNull(ten.at)
    }

    @Test
    fun aMorningChoicePressedTooLateMovesOn() {
        // Shown at 20:00 for "Tomorrow 9 am", pressed at 10:00 the next day: the following morning instead.
        val r = SnoozeChoices.resolve(0, at(21, 9), at(21, 10), zone)
        assertEquals(at(22, 9), r.at)
        assertTrue(r.minutes in 1..1440)
    }
}
