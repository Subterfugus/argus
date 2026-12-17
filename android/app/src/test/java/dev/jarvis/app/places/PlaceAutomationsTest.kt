package dev.jarvis.app.places

import dev.jarvis.app.net.PlaceTrigger
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.WireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Event-automation fences (automations.places) beside place reminders. */
class PlaceAutomationsTest {
    private val home = PlaceTrigger(name = "Home", lat = 53.8008, lon = -1.5491, radiusM = 150.0, on = "arrive", deviceId = "me")
    private val t0 = 1_800_000_000_000L
    private val sec = 1_000L
    private val min = 60_000L
    private val hour = 60 * min

    private fun at(north: Double, time: Long) = Fix(home.lat + north / 111_320.0, home.lon, 15.0, time)
    private fun reminder(id: String = "tm_1", p: PlaceTrigger = home) = TimerInfo(id = id, label = "Bins", place = p)
    private fun automation(id: String = "au_1", p: PlaceTrigger = home.copy(every = true)) =
        TimerInfo(id = id, kind = "reminder", label = "Arrive home", dueAt = 0, place = p)

    private fun run(s0: PlaceState, vararg fixes: Fix): Pair<PlaceState, List<Fence>> {
        var s = s0
        val fired = ArrayList<Fence>()
        for (f in fixes) {
            val out = PlacePlan.onFix(s, f, f.at)
            s = out.state
            fired += out.fire
        }
        return s to fired
    }

    /** Outside, then home for over a minute. */
    private fun arrive(s: PlaceState, start: Long) =
        run(s, at(3_000.0, start), at(50.0, start + 10 * min), at(40.0, start + 10 * min + 70 * sec))

    @Test fun theTwoListsNeverReplaceEachOther() {
        var s = PlacePlan.mirror(PlaceState(), listOf(reminder()), "me")
        s = PlacePlan.mirrorAutomations(s, listOf(automation()), "me", "A")
        assertEquals(setOf("tm_1", "au_1"), s.fences.map { it.id }.toSet())

        // A timers.updated afterwards keeps the automation fence, with its state.
        val (moved, _) = run(s, at(3_000.0, t0))
        val again = PlacePlan.mirror(moved, listOf(reminder()), "me")
        val au = again.fences.single { it.id == "au_1" }
        assertEquals(Side.OUTSIDE, au.side)
        assertTrue(au.automation)
        assertEquals("A", au.owner)

        // An empty timers list clears only reminders; an empty automations list only automations.
        assertEquals(listOf("au_1"), PlacePlan.mirror(again, emptyList(), "me").fences.map { it.id })
        val cleared = PlacePlan.mirrorAutomations(again, emptyList(), "me", "A")
        assertEquals(listOf("tm_1"), cleared.fences.map { it.id })
        assertEquals(Side.OUTSIDE, cleared.fences.single().side)
    }

    @Test fun eachListOnlyTakesItsOwnKind() {
        // An "au_" id in timers.list is never a reminder (it would show a notice); a reminder id isn't an automation.
        val s = PlacePlan.mirror(PlaceState(), listOf(reminder(), automation()), "me")
        assertEquals(listOf("tm_1"), s.fences.map { it.id })
        val a = PlacePlan.mirrorAutomations(PlaceState(), listOf(reminder(), automation(), automation("au_2", home.copy(every = true, deviceId = "other"))), "me", "A")
        assertEquals(listOf("au_1"), a.fences.map { it.id })
        // No device named: the PC sent it to this phone, so it's watched.
        val blank = PlacePlan.mirrorAutomations(PlaceState(), listOf(automation(p = home.copy(every = true, deviceId = ""))), "me", "A")
        assertEquals(listOf("au_1"), blank.fences.map { it.id })
        // Paused ones aren't watched.
        assertTrue(PlacePlan.mirrorAutomations(PlaceState(), listOf(automation().copy(paused = true)), "me", "A").fences.isEmpty())
    }

    @Test fun anAutomationFiresAgainAndIsReportedNotShown() {
        val s0 = PlacePlan.mirrorAutomations(PlaceState(), listOf(automation(p = home.copy(every = false))), "me", "A")
        assertTrue("always repeats, even if the PC said once", s0.fences.single().every)
        val (s1, fired1) = arrive(s0, t0)
        val f = fired1.single()
        assertTrue(f.automation)
        assertEquals("au_1", f.id)
        assertEquals("the fence stays watched", listOf("au_1"), s1.fences.map { it.id })
        val report = s1.fired.single()
        assertTrue(report.automation)
        assertFalse(report.once)
        assertEquals("A", report.owner)
        assertEquals(listOf(report), PlacePlan.unsent(s1, "A"))

        // Leave, come back within the cooldown: nothing; after it: again.
        val (s2, soon) = run(s1, at(3_000.0, t0 + 30 * min), at(3_000.0, t0 + 33 * min), at(50.0, t0 + 40 * min), at(40.0, t0 + 42 * min))
        assertTrue(soon.isEmpty())
        val (_, later) = run(s2, at(3_000.0, t0 + 4 * hour), at(3_000.0, t0 + 4 * hour + 3 * min), at(50.0, t0 + 5 * hour), at(40.0, t0 + 5 * hour + 2 * min))
        assertEquals(listOf("au_1"), later.map { it.id })
    }

    @Test fun anotherPairingNeverSendsOrKeepsWatching() {
        var s = PlacePlan.mirror(PlaceState(), listOf(reminder("tm_1", home.copy(on = "arrive"))), "me")
        s = PlacePlan.mirrorAutomations(s, listOf(automation()), "me", "A")
        val (fired, _) = arrive(s, t0)
        assertEquals(setOf("tm_1", "au_1"), fired.fired.map { it.id }.toSet())

        // The reminder's report goes to whichever PC is connected (as before); the automation's only to A.
        assertEquals(setOf("tm_1", "au_1"), PlacePlan.unsent(fired, "A").map { it.id }.toSet())
        assertEquals(listOf("tm_1"), PlacePlan.unsent(fired, "B").map { it.id })

        // Pairing B: A's fence and A's unsent report go; the reminder stays.
        val b = PlacePlan.forOwner(fired, "B")
        assertTrue(b.fences.none { it.automation })
        assertEquals(listOf("tm_1"), b.fired.map { it.id })
        // Unpaired: the same.
        assertTrue(PlacePlan.forOwner(fired, null).fired.none { it.automation })

        // B's own list replaces A's too, even without the pairing hook having run.
        val viaB = PlacePlan.mirrorAutomations(fired, listOf(automation("au_9")), "me", "B")
        assertEquals(listOf("au_9"), viaB.fences.filter { it.automation }.map { it.id })
        assertTrue(viaB.fired.none { it.automation && it.owner == "A" })
        // Same pairing: nothing is lost.
        assertEquals(fired, PlacePlan.forOwner(fired, "A"))
    }

    @Test fun sentReportsAreForgottenOnTheNextList() {
        val s0 = PlacePlan.mirrorAutomations(PlaceState(), listOf(automation()), "me", "A")
        val (s1, _) = arrive(s0, t0)
        val sent = PlacePlan.sent(s1, s1.fired.map { it.id to it.at })
        assertTrue(PlacePlan.unsent(sent, "A").isEmpty())
        assertTrue(PlacePlan.mirrorAutomations(sent, listOf(automation()), "me", "A").fired.isEmpty())
        assertTrue(PlacePlan.prune(sent, t0 + hour).fired.isEmpty())
    }

    @Test fun stateSavedBeforeAutomationsStillReads() {
        val old = """{"fences":[{"id":"tm_1","label":"Bins","name":"Home","lat":1.0,"lon":2.0,"radiusM":150.0,"on":"arrive"}],"fired":[{"id":"tm_2","at":5}]}"""
        val s = WireJson.decodeFromString(PlaceState.serializer(), old)
        assertFalse(s.fences.single().automation)
        assertFalse(s.fired.single().automation)
        assertEquals(listOf("tm_2"), PlacePlan.unsent(s, "B").map { it.id })
        assertEquals(s, PlacePlan.forOwner(s, null))
    }
}
