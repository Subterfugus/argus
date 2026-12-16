package dev.jarvis.app.places

import dev.jarvis.app.net.PlaceTrigger
import dev.jarvis.app.net.TimerInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlacePlanTest {
    private val home = PlaceTrigger(name = "Home", lat = 53.8008, lon = -1.5491, radiusM = 150.0, on = "arrive", deviceId = "me")
    private val t0 = 1_800_000_000_000L
    private val sec = 1_000L
    private val min = 60_000L

    /** A point [north] metres north of home. */
    private fun at(north: Double, acc: Double = 15.0, time: Long) = Fix(home.lat + north / 111_320.0, home.lon, acc, time)

    private fun state(vararg ts: TimerInfo) = PlacePlan.mirror(PlaceState(), ts.toList(), "me")
    private fun reminder(id: String = "tm_1", p: PlaceTrigger = home) = TimerInfo(id = id, label = "Bins", place = p)

    /** Feed fixes in order; returns the ids that went off, in order. */
    private fun run(s0: PlaceState, vararg fixes: Fix): Pair<PlaceState, List<String>> {
        var s = s0
        val fired = ArrayList<String>()
        for (f in fixes) {
            val out = PlacePlan.onFix(s, f, f.at)
            s = out.state
            fired += out.fire.map { it.id }
        }
        return s to fired
    }

    @Test fun classifyHasABandAndIgnoresVagueFixes() {
        val f = state(reminder()).fences.single()
        assertEquals(Side.INSIDE, PlacePlan.classify(f, at(100.0, time = t0)))
        assertNull("in the band", PlacePlan.classify(f, at(180.0, time = t0)))
        assertEquals(Side.OUTSIDE, PlacePlan.classify(f, at(400.0, time = t0)))
        assertNull("a 1 km cell fix at the door says nothing", PlacePlan.classify(f, at(20.0, acc = 1_000.0, time = t0)))
        assertEquals("…but 5 km away it's clearly outside", Side.OUTSIDE, PlacePlan.classify(f, at(5_000.0, acc = 1_000.0, time = t0)))
    }

    @Test fun arriveFiresOnceAfterTheDwell() {
        val (s, fired) = run(
            state(reminder()),
            at(3_000.0, time = t0), // set from 3 km away: outside
            at(50.0, time = t0 + 10 * min), // at the door
            at(40.0, time = t0 + 10 * min + 70 * sec), // still there a minute later
            at(30.0, time = t0 + 20 * min),
        )
        assertEquals(listOf("tm_1"), fired)
        assertTrue("a one-off is done", s.fences.isEmpty())
        assertEquals(listOf("tm_1"), s.fired.map { it.id })
    }

    @Test fun drivingPastDoesNotFire() {
        val (_, fired) = run(
            state(reminder()),
            at(3_000.0, time = t0),
            at(80.0, time = t0 + 5 * min), // passing
            at(900.0, time = t0 + 5 * min + 60 * sec), // gone a minute later
        )
        assertEquals(emptyList<String>(), fired)
    }

    @Test fun beingThereWhenItsSetIsNotArriving() {
        val (s, fired) = run(state(reminder()), at(20.0, time = t0), at(25.0, time = t0 + 5 * min))
        assertEquals(emptyList<String>(), fired)
        assertEquals(Side.INSIDE, s.fences.single().side)
    }

    @Test fun jitterAtTheEdgeNeverFiresLeave() {
        val leave = reminder(p = home.copy(on = "leave", every = true))
        var s = run(state(leave), at(10.0, time = t0)).first
        assertEquals(Side.INSIDE, s.fences.single().side)
        // Fixes wandering around the edge for an hour: in, band, briefly well out, back in.
        val wander = listOf(140.0, 190.0, 160.0, 260.0, 120.0, 210.0, 300.0, 90.0)
        val fired = ArrayList<String>()
        wander.forEachIndexed { i, d ->
            val out = PlacePlan.onFix(s, at(d, acc = 40.0, time = t0 + (i + 1) * 45 * sec), t0 + (i + 1) * 45 * sec)
            s = out.state
            fired += out.fire.map { it.id }
        }
        assertEquals(emptyList<String>(), fired)
    }

    @Test fun leaveNeedsInsideFirstThenTwoMinutesOut() {
        val leave = reminder(p = home.copy(on = "leave"))
        // Set while away: leaving somewhere you never were fires nothing.
        assertEquals(emptyList<String>(), run(state(leave), at(2_000.0, time = t0), at(3_000.0, time = t0 + 5 * min)).second)
        val (_, fired) = run(
            state(leave),
            at(10.0, time = t0),
            at(600.0, time = t0 + 30 * min),
            at(900.0, time = t0 + 30 * min + 60 * sec), // one minute: not yet
            at(1_500.0, time = t0 + 32 * min + 10 * sec),
        )
        assertEquals(listOf("tm_1"), fired)
    }

    @Test fun everyTimeKeepsACooldown() {
        val every = reminder(p = home.copy(every = true))
        var s = state(every)
        val fired = ArrayList<String>()
        var t = t0
        // Away (two fixes 3 min apart, so it counts as gone), then back and staying.
        fun visit() {
            for ((d, step) in listOf(2_000.0 to 20 * min, 2_500.0 to 3 * min, 30.0 to 70 * sec, 30.0 to 70 * sec)) {
                t += step
                val out = PlacePlan.onFix(s, at(d, time = t), t)
                s = out.state
                fired += out.fire.map { it.id }
            }
        }
        visit() // arrives: fires
        visit() // back 40 min later: within the cooldown
        t += 3 * 3_600_000L
        visit() // hours later: fires again
        assertEquals(listOf("tm_1", "tm_1"), fired)
        assertEquals(1, s.fences.size)
    }

    @Test fun mirrorKeepsStateAndDoesNotRevivePendingOneOffs() {
        val (s, _) = run(state(reminder(), reminder("tm_2", home.copy(lat = 51.5, lon = -0.12))), at(3_000.0, time = t0), at(50.0, time = t0 + min), at(50.0, time = t0 + 3 * min))
        assertEquals(listOf("tm_2"), s.fences.map { it.id })
        // Core still lists tm_1 until it hears; it must not come back.
        val again = PlacePlan.mirror(s, listOf(reminder(), reminder("tm_2", home.copy(lat = 51.5, lon = -0.12))), "me")
        assertEquals(listOf("tm_2"), again.fences.map { it.id })
        assertEquals(Side.OUTSIDE, again.fences.single().side)
        // Another phone's reminders aren't watched here.
        assertTrue(PlacePlan.mirror(PlaceState(), listOf(reminder(p = home.copy(deviceId = "other"))), "me").fences.isEmpty())
        // Sent and gone from core's list: forgotten.
        val sent = PlacePlan.sent(again, again.fired.map { it.id to it.at })
        assertTrue(PlacePlan.mirror(sent, listOf(reminder("tm_2", home.copy(lat = 51.5, lon = -0.12))), "me").fired.isEmpty())
    }

    @Test fun olderFixesAreIgnored() {
        val (s, _) = run(state(reminder()), at(3_000.0, time = t0 + 10 * min))
        val out = PlacePlan.onFix(s, at(20.0, time = t0), t0 + 11 * min)
        assertEquals(s, out.state)
    }

    @Test fun checksComeSoonerNearAPlace() {
        val now = t0
        val far = run(state(reminder()), at(50_000.0, time = now)).first
        assertEquals(now + 30 * min, PlacePlan.nextCheck(far, now))
        val near = run(state(reminder()), at(1_500.0, time = now)).first
        val n = PlacePlan.nextCheck(near, now)!!
        assertTrue("near: every 2-4 min, was ${(n - now) / sec}s", n - now in 2 * min..4 * min)
        val pending = run(state(reminder()), at(1_500.0, time = now), at(40.0, time = now + 10 * sec)).first
        assertEquals(now + 10 * sec + PlacePlan.ARRIVE_DWELL_MS + 5 * sec, PlacePlan.nextCheck(pending, now + 10 * sec))
        assertNull(PlacePlan.nextCheck(PlaceState(), now))
    }
}
