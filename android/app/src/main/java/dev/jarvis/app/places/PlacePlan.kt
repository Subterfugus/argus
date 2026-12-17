package dev.jarvis.app.places

import dev.jarvis.app.net.TimerInfo
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.serialization.Serializable

/**
 * Place reminders on the phone: pure logic (no Android), unit-tested on the JVM; [Places] does the storage, the
 * location requests, alarms and notifications.
 *
 * Core resolves the place once, when the reminder is set; from then on every decision here is a distance check
 * against a stored circle, made on the phone with no network and no AI.
 *
 * GPS jitter is handled twice over:
 *  - a hysteresis band: a fix counts as inside only within the radius (and accurate enough to tell), as outside
 *    only beyond radius + [margin] even when pulled toward the centre by its own accuracy; in between it changes
 *    nothing;
 *  - dwell: a new side must still hold [ARRIVE_DWELL_MS] / [LEAVE_DWELL_MS] later (a second fix) before it counts,
 *    so driving past a shop or a fix that wanders out of the house for a minute fires nothing.
 * "Leave" fires only after being inside first. "Every time" repeats at most once per [COOLDOWN_MS].
 */
object PlacePlan {
    const val ARRIVE_DWELL_MS = 60_000L
    const val LEAVE_DWELL_MS = 120_000L
    /** Same as core's PLACE_COOLDOWN_MS. */
    const val COOLDOWN_MS = 3 * 3_600_000L
    /** One-offs fired here are remembered this long (core's list may still hold them until it hears). */
    const val KEEP_FIRED_MS = 7 * 86_400_000L

    fun margin(radiusM: Double) = max(50.0, radiusM * 0.25)

    /** Metres between two points (haversine). */
    fun distance(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val r = 6_371_008.8
        val dLat = Math.toRadians(lat2 - lat1)
        val dLon = Math.toRadians(lon2 - lon1)
        val h = sin(dLat / 2).let { it * it } + cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLon / 2).let { it * it }
        return 2 * r * asin(min(1.0, sqrt(h)))
    }

    /** Which side of [f] a fix is on, or null when it can't tell (the band, or too vague a fix). */
    fun classify(f: Fence, fix: Fix): Side? {
        val d = distance(f.lat, f.lon, fix.lat, fix.lon)
        val acc = fix.accuracyM.coerceAtLeast(0.0)
        if (d <= f.radiusM && acc <= max(f.radiusM, 150.0)) return Side.INSIDE
        if (d - min(acc, f.radiusM) > f.radiusM + margin(f.radiusM)) return Side.OUTSIDE
        return null
    }

    /** Event-automation fences (automations.places) have ids like this; core never lists them as timers. */
    const val AUTOMATION_PREFIX = "au_"

    fun isAutomation(id: String) = id.startsWith(AUTOMATION_PREFIX)

    /**
     * Core's pending list replaces the reminder fences this phone watches ([deviceId]'s place reminders). Fences already
     * watched keep their state; new ones start [Side.UNKNOWN] with [Fence.fresh] set (their first fix only sets
     * the side). One-offs this phone already fired aren't taken back while core catches up. Automation fences are
     * left alone (they have their own list, [mirrorAutomations]), and an automation id in this list is ignored.
     */
    fun mirror(s: PlaceState, pending: List<TimerInfo>, deviceId: String): PlaceState =
        mirrorPart(s, pending.filter { it.place != null && it.place.deviceId == deviceId && !isAutomation(it.id) }, owner = null)

    /**
     * automations.places (a fetch or a push): the event automations this phone watches for the pairing [owner],
     * replacing every automation fence. An empty list clears them. Fences of another pairing are dropped first, so
     * they never fire or report. Automation fences always repeat ([Fence.every]): core removes one by leaving it out.
     */
    fun mirrorAutomations(s: PlaceState, pending: List<TimerInfo>, deviceId: String, owner: String): PlaceState =
        mirrorPart(
            forOwner(s, owner),
            pending.filter { it.place != null && isAutomation(it.id) && (it.place.deviceId.isEmpty() || it.place.deviceId == deviceId) },
            owner = owner,
        )

    /** Only [owner]'s automation fences and unsent automation reports survive a pairing change (null: none do). */
    fun forOwner(s: PlaceState, owner: String?): PlaceState = s.copy(
        fences = s.fences.filter { !it.automation || (owner != null && it.owner == owner) },
        fired = s.fired.filter { !it.automation || (owner != null && it.owner == owner) },
    )

    /** Replace one source's fences (reminders when [owner] is null, else that pairing's automations). */
    private fun mirrorPart(s: PlaceState, pending: List<TimerInfo>, owner: String?): PlaceState {
        val automation = owner != null
        val (mine, others) = s.fences.partition { it.automation == automation }
        val prev = mine.associateBy { it.id }
        val fired = s.fired.filter { it.once && it.automation == automation }.mapTo(HashSet()) { it.id }
        val fences = pending
            .filter { !it.paused && it.id !in fired }
            .map { t ->
                val p = t.place!!
                val old = prev[t.id]
                val moved = old != null && (old.lat != p.lat || old.lon != p.lon || old.radiusM != p.radiusM)
                val base = old?.takeIf { !moved } ?: Fence(id = t.id, label = t.label, name = p.name, lat = p.lat, lon = p.lon, radiusM = p.radiusM, on = p.on, fresh = true)
                base.copy(
                    label = t.label,
                    name = p.name,
                    on = p.on,
                    every = automation || p.every,
                    conversationId = t.conversationId,
                    firedAt = maxOf(base.firedAt ?: 0L, p.firedAt ?: 0L).takeIf { it > 0 },
                    automation = automation,
                    owner = owner,
                )
            }
        // A one-off core no longer lists is done there: stop remembering it once core has been told.
        val listed = pending.mapTo(HashSet()) { it.id }
        val keepFired = s.fired.filter { it.automation != automation || !it.sent || (it.once && it.id in listed) }
        return s.copy(fences = if (automation) others + fences else fences + others, fired = keepFired)
    }

    /**
     * A fix at [now]. Returns the new state and the fences that went off. [Fix.at] is when the fix was taken: an old
     * fix (a passive or last-known one) still counts, as of then.
     */
    fun onFix(s: PlaceState, fix: Fix, now: Long): FixOutcome {
        // A passive or last-known fix older than one already used says nothing new.
        if (s.lastFix != null && fix.at < s.lastFix.at) return FixOutcome(s, emptyList())
        val fire = ArrayList<Fence>()
        val fences = s.fences.map { f ->
            val side = classify(f, fix) ?: return@map f.copy(fresh = false)
            val (next, went) = step(f, side, fix.at, now)
            if (went) fire += next
            next
        }
        var st = s.copy(fences = fences, lastFix = fix)
        for (f in fire) {
            st = if (f.every) st else st.copy(fences = st.fences.filterNot { it.id == f.id })
            st = st.copy(fired = st.fired + Fired(f.id, now, once = !f.every, automation = f.automation, owner = f.owner))
        }
        return FixOutcome(prune(st, now), fire)
    }

    /** One fence, one observed side at [at]. Returns the fence and whether it goes off now. */
    fun step(f: Fence, side: Side, at: Long, now: Long): Pair<Fence, Boolean> {
        // The first fix after it was set only says where the phone is: being there already isn't arriving.
        if (f.fresh) return f.copy(side = side, since = at, pending = null, fresh = false) to false
        if (side == f.side) return f.copy(pending = null) to false
        val dwell = dwellFor(f.side, side)
        val pending = f.pending
        val startedAt = if (pending == side) f.pendingSince else at
        if (at - startedAt < dwell) return f.copy(pending = side, pendingSince = startedAt) to false
        val from = f.side
        val moved = f.copy(side = side, since = startedAt, pending = null, pendingSince = 0)
        val trigger = when (f.on) {
            "leave" -> from == Side.INSIDE && side == Side.OUTSIDE
            else -> from != Side.INSIDE && side == Side.INSIDE
        }
        if (!trigger) return moved to false
        if (f.every && f.firedAt != null && now - f.firedAt < COOLDOWN_MS) return moved to false
        return moved.copy(firedAt = now) to true
    }

    /** UNKNOWN → OUTSIDE needs no wait (nothing fires on it); everything else is confirmed by a later fix. */
    fun dwellFor(from: Side, to: Side): Long = when {
        to == Side.INSIDE -> ARRIVE_DWELL_MS
        from == Side.INSIDE -> LEAVE_DWELL_MS
        else -> 0L
    }

    /**
     * When to look again (a fresh fix), or null for "only when something wakes us" (a proximity alert, a passive
     * fix). Confirming a pending side comes first; then the closer the phone is to a circle it could cross, the
     * sooner: inside a "leave" circle every 10 min, within 3 km of an "arrive" circle every 2-4 min, within 20 km
     * every 10 min, further every 30 min. All of these are single low-power fixes, not a running GPS.
     */
    fun nextCheck(s: PlaceState, now: Long): Long? {
        if (s.fences.isEmpty()) return null
        val confirm = s.fences.mapNotNull { f -> f.pending?.let { f.pendingSince + dwellFor(f.side, it) + 5_000 } }.minOrNull()
        val fix = s.lastFix
        val base = fix?.at ?: 0L
        var every = 30 * 60_000L
        for (f in s.fences) {
            if (f.on == "leave" && f.side == Side.INSIDE) every = min(every, 10 * 60_000L)
            if (f.on != "leave" && f.side != Side.INSIDE && fix != null) {
                val edge = distance(f.lat, f.lon, fix.lat, fix.lon) - f.radiusM
                every = min(every, when {
                    edge < 3_000 -> (edge / 15.0 * 1000).toLong().coerceIn(2 * 60_000L, 4 * 60_000L)
                    edge < 20_000 -> 10 * 60_000L
                    else -> 30 * 60_000L
                })
            }
            if (f.side == Side.UNKNOWN) every = min(every, 10 * 60_000L)
        }
        val routine = maxOf(base + every, now + 60_000)
        return listOfNotNull(confirm?.coerceAtLeast(now + 1_000), routine).minOrNull()
    }

    /** Reports still to send on a connection to the pairing [owner]: every reminder's, only that pairing's automations. */
    fun unsent(s: PlaceState, owner: String): List<Fired> = s.fired.filter { !it.sent && (!it.automation || it.owner == owner) }

    /** Core heard about these fired reports. */
    fun sent(s: PlaceState, ids: Collection<Pair<String, Long>>): PlaceState {
        val k = ids.toSet()
        return s.copy(fired = s.fired.map { if ((it.id to it.at) in k) it.copy(sent = true) else it })
    }

    fun prune(s: PlaceState, now: Long): PlaceState = s.copy(fired = s.fired.filter { !it.sent || (it.once && now - it.at < KEEP_FIRED_MS) }.takeLast(100))

    /** "arrived at Home", "left Work". */
    fun what(f: Fence): String = if (f.on == "leave") "left ${f.name}" else "arrived at ${f.name}"
}

enum class Side { UNKNOWN, INSIDE, OUTSIDE }

@Serializable
data class Fix(val lat: Double, val lon: Double, val accuracyM: Double, val at: Long)

@Serializable
data class Fence(
    val id: String,
    val label: String,
    val name: String,
    val lat: Double,
    val lon: Double,
    val radiusM: Double,
    /** "arrive" | "leave". */
    val on: String,
    val every: Boolean = false,
    val conversationId: String? = null,
    /** The side last confirmed. */
    val side: Side = Side.UNKNOWN,
    val since: Long = 0,
    /** A different side seen at [pendingSince], waiting for its dwell. */
    val pending: Side? = null,
    val pendingSince: Long = 0,
    val firedAt: Long? = null,
    /** Just set: the next fix only says where the phone is. */
    val fresh: Boolean = false,
    /** An event automation's fence (automations.places): reported to core, never shown as a reminder. */
    val automation: Boolean = false,
    /** The pairing an automation fence came from (null for reminders). */
    val owner: String? = null,
)

@Serializable
data class Fired(
    val id: String,
    val at: Long,
    val sent: Boolean = false,
    val once: Boolean = true,
    val automation: Boolean = false,
    /** For an automation: the only pairing this report may ever be sent to. */
    val owner: String? = null,
)

@Serializable
data class PlaceState(
    val fences: List<Fence> = emptyList(),
    /** Fired here; [Fired.sent] once core heard (timers.placeFired). */
    val fired: List<Fired> = emptyList(),
    val lastFix: Fix? = null,
)

data class FixOutcome(val state: PlaceState, val fire: List<Fence>)
