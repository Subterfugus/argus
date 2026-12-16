package dev.jarvis.app.offline

import android.content.Context
import dev.jarvis.app.alarms.AlarmCancel
import dev.jarvis.app.alarms.AlarmLog
import dev.jarvis.app.alarms.PhoneAlarms
import dev.jarvis.app.calendar.CalendarStore
import dev.jarvis.app.net.PhoneAlarmReport
import dev.jarvis.app.lists.ListsStore
import dev.jarvis.app.net.Risk
import dev.jarvis.app.places.Parking
import dev.jarvis.app.places.ParkingPlan
import dev.jarvis.app.net.TimerKinds
import dev.jarvis.app.tools.ContactLookup
import dev.jarvis.app.reminders.Backups
import dev.jarvis.app.tools.BatteryInfo
import dev.jarvis.app.tools.Dnd
import dev.jarvis.app.tools.Finder
import dev.jarvis.app.tools.JarvisNotificationListener
import dev.jarvis.app.tools.Media
import dev.jarvis.app.tools.PhoneTools
import dev.jarvis.app.tools.ToolOutcome
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

sealed interface OfflineResponse {
    /** [holdable]: only the PC can do it; the user may send it when the PC is back. */
    data class Reply(val text: String, val ok: Boolean = true, val holdable: Boolean = false) : OfflineResponse

    /** A consequential action (call, SMS) that needs an explicit tap first. */
    data class Confirm(
        val title: String,
        val detail: String,
        val risk: String,
        val approveLabel: String,
        val run: suspend () -> ToolOutcome,
    ) : OfflineResponse
}

/** Handles requests on-device when the PC brain is unreachable: phone actions only. */
class OfflineAssistant(
    private val ctx: Context,
    private val tools: PhoneTools,
    private val lists: ListsStore,
    private val calendar: CalendarStore,
) {

    /** [name]: the assistant's name, so "Friday, set a timer" works when it's called Friday. */
    suspend fun handle(text: String, pcName: String?, paired: Boolean, name: String? = null): OfflineResponse {
        val intent = IntentParser.parse(text, LocalDateTime.now(), name)
        return withContext(Dispatchers.Default) { respond(intent, pcName, paired) }
    }

    private suspend fun respond(intent: PhoneIntent, pcName: String?, paired: Boolean): OfflineResponse = when (intent) {
        // The PC never saw these: the phone keeps a record and reports it when the PC is back (alarms.report).
        is PhoneIntent.SetTimer -> tools.setTimer(intent.seconds, intent.label, QuickAlarms.timerSet(intent.seconds.coerceIn(1, 86_400), intent.label))
            .recorded { AlarmLog.setTimer(PhoneAlarms.newKey(), System.currentTimeMillis(), intent.seconds.coerceIn(1, 86_400), intent.label) }
        PhoneIntent.CancelTimer -> tools.cancelTimer().recorded { AlarmLog.cancelTimer(PhoneAlarms.newKey(), System.currentTimeMillis()) }
        is PhoneIntent.SetAlarm -> setAlarm(intent)
        is PhoneIntent.CancelAlarm -> cancelAlarm(intent)
        is PhoneIntent.Call -> when (val r = tools.resolveContact(intent.who)) {
            is ContactLookup.Found -> {
                val match = r.match
                OfflineResponse.Confirm(
                    title = "Call ${match.name}?",
                    detail = if (match.name == match.number) match.number else "${match.kind.replaceFirstChar { it.uppercase() }} · ${match.number}",
                    risk = Risk.RISKY,
                    approveLabel = "Call",
                    run = { tools.callNumber(match) },
                )
            }
            // Two people fit: ask, never guess who to ring.
            is ContactLookup.Ambiguous -> OfflineResponse.Reply(r.question)
            ContactLookup.NotFound -> notFound(intent.who)
        }
        is PhoneIntent.Text -> {
            // Each way of splitting "text alex jones hi" into who and what; the best-matching person wins, and two
            // people fitting the same words is a question, not a guess.
            val candidates = listOf(intent.who to intent.body) + intent.alternatives
            val looked = candidates.filter { it.second.isNotBlank() }.map { (who, body) -> Triple(who, body, tools.resolveContact(who)) }
            val found = looked.mapNotNull { (_, body, r) -> (r as? ContactLookup.Found)?.let { it.match to body } }
                .maxByOrNull { it.first.score }
            val ambiguous = looked.firstNotNullOfOrNull { it.third as? ContactLookup.Ambiguous }
            when {
                found != null && (ambiguous == null || found.first.score >= 0.99) -> {
                    val (match, body) = found
                    OfflineResponse.Confirm(
                        title = "Text ${match.name}?",
                        detail = (if (match.name == match.number) "" else "${match.kind.replaceFirstChar { it.uppercase() }} · ${match.number}\n") + body,
                        risk = Risk.DANGEROUS,
                        approveLabel = "Send",
                        run = { tools.sendSmsTo(match, body) },
                    )
                }
                ambiguous != null -> OfflineResponse.Reply(ambiguous.question)
                else -> notFound(intent.who)
            }
        }
        is PhoneIntent.OpenApp -> tools.openApp(intent.name).reply()
        is PhoneIntent.Remind -> {
            // A phone-only alarm now; handed to the PC (once, by key) when it's back in reach.
            val now = LocalDateTime.now()
            Backups.remindLocally(ctx, intent.text, intent.at.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli())
            OfflineResponse.Reply(ReminderText.confirm(intent.text, intent.at, now))
        }
        is PhoneIntent.Flashlight -> tools.torch.set(intent.on).let { OfflineResponse.Reply(it.second, it.first) }
        PhoneIntent.Battery -> OfflineResponse.Reply(BatteryInfo.describe(ctx))
        is PhoneIntent.Dnd -> withContext(Dispatchers.Main) { Dnd.set(ctx, intent.on) }.let { OfflineResponse.Reply(it.second, it.first) }
        is PhoneIntent.Media -> OfflineResponse.Reply(Media.control(ctx, intent.action))
        PhoneIntent.FindPhone -> OfflineResponse.Reply(Finder.ring(ctx, 20))
        PhoneIntent.StopFinding -> OfflineResponse.Reply(if (Finder.stop()) "Stopped ringing." else "The phone wasn't ringing.")
        PhoneIntent.Notifications -> JarvisNotificationListener.summarize(ctx).let { OfflineResponse.Reply(it.second, it.first) }
        PhoneIntent.Location -> tools.location().reply()
        PhoneIntent.TimeNow -> OfflineResponse.Reply("It's ${LocalDateTime.now().format(DateTimeFormatter.ofPattern("h:mm a", Locale.getDefault()))}.")
        PhoneIntent.DateToday -> OfflineResponse.Reply("It's ${LocalDateTime.now().format(DateTimeFormatter.ofPattern("EEEE, MMMM d", Locale.getDefault()))}.")
        is PhoneIntent.ListAdd -> listAdd(intent) ?: unknown(intent.whole, pcName, paired)
        is PhoneIntent.ListRemove -> listRemove(intent) ?: unknown(intent.whole, pcName, paired)
        is PhoneIntent.ListRead -> listRead(intent)
        is PhoneIntent.Agenda -> agenda(intent.span)
        PhoneIntent.ParkingWhere -> {
            // The spot saved on the phone (Home's parking sheet has the map and directions).
            val spot = ParkingPlan.current(Parking.load(ctx))
            OfflineResponse.Reply(ParkingPlan.say(spot, System.currentTimeMillis()), ok = spot != null)
        }
        is PhoneIntent.ParkHere -> try {
            val spot = Parking.saveHere(ctx, intent.note)
            OfflineResponse.Reply("Saved where you parked" + (spot.address?.takeIf { it.isNotBlank() }?.let { ": $it." } ?: "."))
        } catch (e: IllegalStateException) {
            OfflineResponse.Reply(e.message ?: "Couldn't save the spot.", ok = false)
        }
        is PhoneIntent.Navigate -> tools.navigate(intent.destination, intent.mode, searchOnly = false).reply()
        is PhoneIntent.Clarify -> OfflineResponse.Reply(intent.prompt)
        is PhoneIntent.Unknown -> OfflineResponse.Reply(offlineMessage(pcName, paired), ok = false, holdable = paired)
    }

    private fun h24() = android.text.format.DateFormat.is24HourFormat(ctx)

    /** The last same-time alarm refused, so asking again within 15 minutes sets it (the PC's rule too). */
    @Volatile private var refused: QuickAlarms.Refused? = null

    private fun setAlarm(i: PhoneIntent.SetAlarm): OfflineResponse {
        val now = System.currentTimeMillis()
        val zone = ZoneId.systemDefault()
        if (QuickAlarms.isDuplicate(i.hour, i.minute, knownAlarms(), zone, refused, now)) {
            refused = QuickAlarms.Refused(i.hour, i.minute, now)
            return OfflineResponse.Reply(QuickAlarms.duplicateText(i.hour, i.minute, h24()))
        }
        refused = null
        return tools.setAlarm(i.hour, i.minute, i.label, QuickAlarms.alarmSet(i.hour, i.minute, i.label, h24()))
            .recorded { AlarmLog.setAlarm(PhoneAlarms.newKey(), now, i.hour, i.minute, i.label) }
    }

    private fun ToolOutcome.reply() = OfflineResponse.Reply(text, ok)

    private fun ToolOutcome.recorded(report: () -> PhoneAlarmReport): OfflineResponse.Reply {
        if (ok) runCatching { PhoneAlarms.record(ctx, report()) }
        return reply()
    }

    /** The phone's alarms as it knows them: the calendar's copy of the PC's record, plus what it did offline. */
    private fun knownAlarms(): List<AlarmLog.Upcoming> =
        AlarmLog.upcoming(calendar.events.value, PhoneAlarms.load(ctx).queue, System.currentTimeMillis(), ZoneId.systemDefault())

    private fun cancelAlarm(i: PhoneIntent.CancelAlarm): OfflineResponse {
        val zone = ZoneId.systemDefault()
        val known = knownAlarms()
        val hour = i.hour?.let { AlarmLog.resolveHour(it, i.minute ?: 0, i.meridiemSaid, known, zone) }
        val plan = AlarmCancel.plan(hour, i.minute, i.label, AlarmLog.repeats(known, hour, i.minute, i.label, zone))
            ?: return OfflineResponse.Reply("What time is the alarm?", ok = false)
        val out = tools.cancelAlarm(plan)
        // Only a dismissal is reported: when the alarm list was just opened (a repeating alarm, or a clock app that
        // only opens its list, like Samsung's), the user may leave the alarm on.
        if (out.ok && plan.dismisses && !tools.clockOpensListOnly()) {
            runCatching { PhoneAlarms.record(ctx, AlarmLog.cancelAlarm(PhoneAlarms.newKey(), System.currentTimeMillis(), plan.hour, plan.minute, plan.label)) }
        }
        return out.reply()
    }

    private fun notFound(who: String) = if (!tools.contacts.hasPermission()) {
        OfflineResponse.Reply("I need access to your contacts to find $who. You can grant it in Settings.", ok = false)
    } else {
        OfflineResponse.Reply("I couldn't find $who in your contacts.", ok = false)
    }

    private fun unknown(text: String, pcName: String?, paired: Boolean) =
        OfflineResponse.Reply(offlineMessage(pcName, paired), ok = false, holdable = paired)

    // ── Lists (the copy saved on the phone; changes go to the PC when it's back) ──

    /** null: no list by that name and it may not have been about a list at all (the PC can take it later). */
    private fun listAdd(i: PhoneIntent.ListAdd): OfflineResponse? {
        val all = lists.lists.value
        val list = when (val t = ListWords.target(i.list, all)) {
            is ListWords.Target.One -> t.list
            is ListWords.Target.Ask -> return OfflineResponse.Reply(t.question)
            ListWords.Target.None -> {
                if (!i.saidList || i.list == null) {
                    return if (i.saidList) OfflineResponse.Reply("You don't have any lists yet. Say which one, like “add milk to my shopping list”.") else null
                }
                val name = i.list.replaceFirstChar { it.uppercase() }
                val id = lists.create(name) ?: return null
                lists.lists.value.firstOrNull { it.id == id } ?: return null
            }
        }
        // "Mac and cheese" already on the list stays one item.
        val items = if (ListWords.item(i.whole, list, includeDone = true) != null) listOf(i.whole) else i.items
        val added = ArrayList<String>()
        val already = ArrayList<String>()
        for (item in items) if (lists.add(list.id, item)) added += item else already += item
        val name = list.name
        val parts = ArrayList<String>()
        if (added.isNotEmpty()) parts += "Added ${ListWords.and(added.map { it.lowercase() })} to $name."
        if (already.isNotEmpty()) {
            val a = ListWords.and(already.map { it.lowercase() }).replaceFirstChar { it.uppercase() }
            parts += if (already.size == 1) "$a is already on it." else "$a are already on it."
        }
        return OfflineResponse.Reply(parts.joinToString(" "))
    }

    private fun listRemove(i: PhoneIntent.ListRemove): OfflineResponse? {
        val all = lists.lists.value
        val candidates: List<dev.jarvis.app.net.UserList> = when (val t = ListWords.target(i.list, all)) {
            is ListWords.Target.One -> listOf(t.list)
            // No list named: wherever the item is.
            is ListWords.Target.Ask -> if (i.list == null) all else return OfflineResponse.Reply(t.question)
            ListWords.Target.None -> return if (i.list != null && i.saidList) OfflineResponse.Reply("There's no ${i.list} list.") else null
        }
        val items = i.items.let { split -> if (candidates.any { ListWords.item(i.whole, it) != null }) listOf(i.whole) else split }
        val done = ArrayList<String>()
        val missing = ArrayList<String>()
        var where: String? = null
        for (said in items) {
            val hits = candidates.mapNotNull { l -> ListWords.item(said, l)?.let { l to it } }
            when {
                hits.isEmpty() -> missing += said
                hits.size > 1 -> return OfflineResponse.Reply("${said.replaceFirstChar { it.uppercase() }} is on ${ListWords.and(hits.map { it.first.name })}. Which list?")
                else -> {
                    val (l, item) = hits[0]
                    if (i.done) lists.setDone(l.id, item.id, true) else lists.remove(l.id, item.id)
                    done += item.text.lowercase()
                    where = if (where == null || where == l.name) l.name else ""
                }
            }
        }
        // Nothing matched and no list was named: maybe it wasn't about a list ("take the day off").
        if (done.isEmpty() && i.list == null && !i.saidList && candidates.size != 1) return null
        val parts = ArrayList<String>()
        if (done.isNotEmpty()) {
            val verb = if (i.done) "Crossed" else "Took"
            val off = where?.takeIf { it.isNotEmpty() }?.let { " off $it" } ?: " off"
            parts += "$verb ${ListWords.and(done)}$off."
        }
        if (missing.isNotEmpty()) {
            val m = ListWords.and(missing.map { it.lowercase() }).replaceFirstChar { it.uppercase() }
            val on = candidates.singleOrNull()?.name?.let { " on $it" } ?: " on your lists"
            parts += if (missing.size == 1) "$m isn't$on." else "$m aren't$on."
        }
        return OfflineResponse.Reply(parts.joinToString(" "), ok = done.isNotEmpty())
    }

    private fun listRead(i: PhoneIntent.ListRead): OfflineResponse {
        val list = when (val t = ListWords.target(i.list, lists.lists.value)) {
            is ListWords.Target.One -> t.list
            is ListWords.Target.Ask -> return OfflineResponse.Reply(t.question)
            ListWords.Target.None -> return OfflineResponse.Reply(if (i.list != null) "There's no ${i.list} list." else "You don't have any lists yet.")
        }
        val open = list.items.filter { !it.done }.map { it.text }
        if (open.isEmpty()) return OfflineResponse.Reply("${list.name} is empty.")
        val shown = open.take(12)
        val more = open.size - shown.size
        return OfflineResponse.Reply("${list.name}: ${ListWords.and(shown + listOfNotNull(if (more > 0) "$more more" else null))}.")
    }

    // ── Calendar and reminders (saved on the phone) ──

    private fun agenda(span: AgendaSpan): OfflineResponse {
        val zone = ZoneId.systemDefault()
        val now = System.currentTimeMillis()
        // Alarm entries: phone alarms and timers kept (with ones set offline), the PC's reminders listed from Backups.
        val events = AlarmLog.agendaItems(calendar.events.value, PhoneAlarms.load(ctx).queue, zone)
        val reminders = Backups.load(ctx).items
            .filter { it.kind == TimerKinds.REMINDER }
            .distinctBy { it.key }
            .map { AgendaText.Item(it.label, it.dueAt, reminder = true) }
        val items = events + reminders
        val h24 = android.text.format.DateFormat.is24HourFormat(ctx)
        val today = LocalDate.now(zone)
        return OfflineResponse.Reply(
            when (span) {
                AgendaSpan.TODAY -> AgendaText.day(items, today, now, zone, h24)
                AgendaSpan.TOMORROW -> AgendaText.day(items, today.plusDays(1), now, zone, h24)
                AgendaSpan.NEXT -> AgendaText.next(items, now, zone, h24)
            },
        )
    }

    companion object {
        const val CAPABILITIES = "timers, alarms, reminders, your lists and calendar, calls, texts, directions, where you parked, opening apps, the flashlight, Do Not Disturb, media and battery"

        fun offlineMessage(pcName: String?, paired: Boolean): String = if (!paired) {
            "I'm not connected to your PC yet, so for now I can only handle phone actions — $CAPABILITIES."
        } else {
            "I can't reach ${pcName ?: "your PC"} right now, so I'm limited to phone actions — $CAPABILITIES. The rest will have to wait until it's back."
        }
    }
}
