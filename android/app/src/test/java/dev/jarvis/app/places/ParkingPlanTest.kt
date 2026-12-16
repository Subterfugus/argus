package dev.jarvis.app.places

import dev.jarvis.app.net.ParkingSpot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ParkingPlanTest {
    private val a = ParkingSpot(lat = 53.8, lon = -1.55, at = 1_000L, note = "level 3")
    private val b = ParkingSpot(lat = 53.81, lon = -1.56, at = 2_000L)

    @Test fun saveKeepsHistoryNewestFirst() {
        val s = ParkingPlan.save(ParkingPlan.save(ParkingState(), a), b)
        assertEquals(b, ParkingPlan.current(s))
        assertEquals(listOf(a), s.history)
        assertTrue(s.unsynced)
    }

    @Test fun clearIsANewerRecordSoAnOldSaveCantComeBack() {
        val s = ParkingPlan.clear(ParkingPlan.save(ParkingState(), a).copy(unsynced = false), now = 5_000L)
        assertNull(ParkingPlan.current(s))
        assertEquals(5_000L, s.spot!!.at)
        val synced = s.copy(unsynced = false)
        assertNull("the PC still had the old one", ParkingPlan.current(ParkingPlan.fromCore(synced, a)))
    }

    @Test fun thePcWinsWhenNewerAndAPickUpThereClearsIt() {
        val mine = ParkingPlan.save(ParkingState(), a).copy(unsynced = false)
        assertEquals(b, ParkingPlan.current(ParkingPlan.fromCore(mine, b)))
        assertNull("picked up, said on the PC", ParkingPlan.current(ParkingPlan.fromCore(mine, null)))
        // An unsent change here goes first.
        val unsent = ParkingPlan.save(ParkingState(), a)
        assertEquals(a, ParkingPlan.current(ParkingPlan.fromCore(unsent, null)))
        // A note edited on the PC side (same time).
        assertEquals("row F", ParkingPlan.current(ParkingPlan.fromCore(mine, a.copy(note = "row F")))!!.note)
    }

    @Test fun noteKeepsTheTime() {
        val s = ParkingPlan.note(ParkingPlan.save(ParkingState(), a).copy(unsynced = false), "  row F ")
        assertEquals("row F", s.spot!!.note)
        assertEquals(a.at, s.spot!!.at)
        assertTrue(s.unsynced)
        assertTrue("an older copy sent doesn't count", ParkingPlan.synced(s, a).unsynced)
        assertFalse(ParkingPlan.synced(s, s.spot!!).unsynced)
    }

    @Test fun wordsForTimeDistanceAndDirection() {
        assertEquals("just now", ParkingPlan.ago(30_000))
        assertEquals("25 min ago", ParkingPlan.ago(25 * 60_000L))
        assertEquals("2 h 5 min ago", ParkingPlan.ago(125 * 60_000L))
        assertEquals("7 h ago", ParkingPlan.ago(7 * 3_600_000L + 600_000))
        assertEquals("2 days ago", ParkingPlan.ago(50 * 3_600_000L))
        assertEquals("350 m", ParkingPlan.distanceText(347.0))
        assertEquals("1.2 km", ParkingPlan.distanceText(1_234.0))
        assertEquals("north-east", ParkingPlan.compass(ParkingPlan.bearing(53.8, -1.55, 53.81, -1.533)))
        assertEquals("south", ParkingPlan.compass(ParkingPlan.bearing(53.8, -1.55, 53.79, -1.55)))
    }
}
