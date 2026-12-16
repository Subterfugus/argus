package dev.jarvis.app.ui.calendar

import kotlinx.coroutines.delay
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.relocation.bringIntoViewRequester
import dev.jarvis.app.ui.components.fadeEdges
import dev.jarvis.app.ui.chat.PageEdge
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.DangerButton
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.Haptic
import dev.jarvis.app.calendar.CalFields
import dev.jarvis.app.calendar.CalScope
import dev.jarvis.app.calendar.CalState
import dev.jarvis.app.calendar.CalendarSync
import dev.jarvis.app.graph
import dev.jarvis.app.alarms.AlarmWords
import dev.jarvis.app.net.AlarmsCancelResult
import dev.jarvis.app.net.CalendarAlarmInfo
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.CalendarRepeat
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.ui.chat.Page
import dev.jarvis.app.ui.chat.PageHead
import dev.jarvis.app.ui.components.IconBtn
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.haptic
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import java.text.DateFormat
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.time.temporal.TemporalAdjusters
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val zone: ZoneId get() = ZoneId.systemDefault()
private fun LocalDate.ms(): Long = atStartOfDay(zone).toInstant().toEpochMilli()
private fun LocalDateTime.ms(): Long = atZone(zone).toInstant().toEpochMilli()
private fun Long.date(): LocalDate = Instant.ofEpochMilli(this).atZone(zone).toLocalDate()
private fun Long.dateTime(): LocalDateTime = Instant.ofEpochMilli(this).atZone(zone).toLocalDateTime()
private fun timeText(ctx: Context, ms: Long): String = android.text.format.DateFormat.getTimeFormat(ctx).format(Date(ms))
private fun dayText(d: LocalDate): String = d.format(DateTimeFormatter.ofPattern("EEE d MMM", Locale.getDefault()))
private fun wd(d: DayOfWeek) = d.getDisplayName(TextStyle.SHORT, Locale.getDefault())

/** End used for layout: all-day ends are the midnight after; a timed event without an end takes no time. */
private fun endOf(e: CalendarEvent) = e.end ?: if (e.allDay) e.start + 86_400_000L else e.start

/** The events touching [day]: all-day first, then by start. */
fun eventsOn(events: List<CalendarEvent>, day: LocalDate): List<CalendarEvent> {
    val a = day.ms()
    val b = day.plusDays(1).ms()
    return events.filter { e ->
        val end = endOf(e)
        if (end > e.start) e.start < b && end > a else e.start in a until b
    }.sortedWith(compareBy<CalendarEvent>({ !it.allDay }, { it.start }, { it.title }))
}

private fun describeRepeat(r: CalendarRepeat?, start: LocalDate): String {
    r ?: return ""
    val iv = r.interval ?: 1
    fun every(unit: String) = if (iv > 1) (if (iv == 2) "Every other $unit" else "Every $iv ${unit}s") else null
    var s = when (r.freq) {
        "daily" -> every("day") ?: "Daily"
        "weekly" -> {
            val days = r.days?.takeIf { it.isNotEmpty() } ?: listOf(start.dayOfWeek.value % 7)
            if (iv == 1 && days.toSet() == setOf(1, 2, 3, 4, 5)) "Every weekday"
            else "${every("week") ?: "Weekly"} on ${listOf(1, 2, 3, 4, 5, 6, 0).filter { it in days }.joinToString(", ") { wd(DayOfWeek.of(if (it == 0) 7 else it)) }}"
        }
        "monthly" -> (every("month") ?: "Monthly") + if (r.nth != null) " on the ${ordinal(r.nth)} ${wd(start.dayOfWeek)}" else " on day ${start.dayOfMonth}"
        else -> every("year") ?: "Yearly"
    }
    if (r.until != null) s += ", until ${runCatching { dayText(LocalDate.parse(r.until)) }.getOrDefault(r.until)}"
    else if (r.count != null) s += ", ${r.count} times"
    return s
}

private fun ordinal(n: Int) = when (n) {
    -1 -> "last"
    1 -> "first"
    2 -> "second"
    3 -> "third"
    4 -> "fourth"
    else -> "${n}th"
}

private fun nthOf(d: LocalDate): Int = ((d.dayOfMonth + 6) / 7).let { if (it >= 5) -1 else it }

/** What the sheet is showing. */
private sealed interface Sheet {
    data class New(val day: LocalDate, val copy: CalendarEvent? = null) : Sheet
    data class Edit(val event: CalendarEvent) : Sheet
    data class Feed(val event: CalendarEvent) : Sheet
    data class Alarm(val event: CalendarEvent) : Sheet
}

/**
 * Argus's calendar plus linked ones (read-only), from the phone's saved copy: a month grid on top, the agenda
 * from the picked day below, and the add button at the bottom (thumb reach). Works with the PC out of reach;
 * changes go to the PC when it's back.
 */
@Composable
fun CalendarScreen(onBack: () -> Unit) {
    val g = LocalContext.current.graph
    val view = LocalView.current
    val events by g.calendar.events.collectAsStateWithLifecycle()
    val state by g.calendar.state.collectAsStateWithLifecycle()
    val pending by g.calendar.pending.collectAsStateWithLifecycle()
    val syncing by g.calendar.syncing.collectAsStateWithLifecycle()
    val hasCalendar by g.calendar.pcHasCalendar.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val online = conn is ConnState.Connected
    val pcName = (conn as? ConnState.Connected)?.desktopName

    val today = LocalDate.now(zone)
    var selectedEpoch by rememberSaveable { mutableStateOf(today.toEpochDay()) }
    val selected = LocalDate.ofEpochDay(selectedEpoch)
    var month by rememberSaveable { mutableStateOf(YearMonth.from(today).toString()) }
    val ym = YearMonth.parse(month)
    var sheet by remember { mutableStateOf<Sheet?>(null) }

    // A month outside the saved window is fetched while the PC is reachable.
    val gridStart = ym.atDay(1).with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
    LaunchedEffect(month, online) { g.calendar.ensure(gridStart.ms(), gridStart.plusDays(42).ms()) }

    fun pick(d: LocalDate) {
        selectedEpoch = d.toEpochDay()
        if (YearMonth.from(d) != ym) month = YearMonth.from(d).toString()
    }

    fun newEvent() {
        if (hasCalendar == false) {
            g.assistant.notice("Argus on ${pcName ?: "your PC"} needs an update to add events.")
            return
        }
        view.haptic(Haptic.TICK)
        sheet = Sheet.New(selected)
    }

    Page {
        PageHead("Calendar", onBack, trailing = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (selected != today || ym != YearMonth.from(today)) SecondaryButton("Today", { pick(today) })
                PrimaryButton(
                    "New event",
                    ::newEvent,
                    Modifier.semantics { contentDescription = "New event on ${dayText(selected)}" },
                    icon = JIcons.Plus,
                )
            }
        })
        SyncLine(online, hasCalendar, syncing, state, pcName)
        MonthBar(ym, onPrev = { month = ym.minusMonths(1).toString() }, onNext = { month = ym.plusMonths(1).toString() })
        MonthGrid(ym, gridStart, selected, today, events, onPick = { view.haptic(Haptic.TICK); pick(it) })
        Box(Modifier.weight(1f).fillMaxWidth()) {
            Agenda(selected, today, events, pending, onOpen = { e -> sheet = if (e.alarm != null) Sheet.Alarm(e) else if (e.editable) Sheet.Edit(e) else Sheet.Feed(e) })
        }
    }

    when (val s = sheet) {
        null -> Unit
        is Sheet.Alarm -> AlarmSheet(s.event, online, pcName, onDismiss = { sheet = null })
        is Sheet.Feed -> FeedSheet(s.event, onDismiss = { sheet = null }, onCopy = { sheet = Sheet.New(s.event.start.date(), s.event) })
        is Sheet.New -> EventSheet(null, s.copy, s.day, onDismiss = { sheet = null })
        is Sheet.Edit -> EventSheet(s.event, null, s.event.start.date(), onDismiss = { sheet = null })
    }
}

@Composable
private fun SyncLine(online: Boolean, hasCalendar: Boolean?, syncing: Boolean, state: CalState, pcName: String?) {
    val n = state.ops.size
    val changes = if (n == 1) "1 change" else "$n changes"
    val (color, text) = when {
        online && hasCalendar == false -> J.warm to "Linked calendars only · PC needs an update"
        online && (syncing || n > 0) -> J.accent to "Syncing $changes…"
        online && state.loaded -> J.accent to "Up to date with ${pcName ?: "your PC"}"
        online -> J.accent to "Checking ${pcName ?: "your PC"}…"
        n > 0 -> J.warm to "Offline · $changes saved on this phone"
        state.syncedAt > 0 -> J.textQuiet to "Offline · saved copy from ${since(state.syncedAt)}"
        else -> J.textQuiet to "Offline"
    }
    Text(
        text,
        style = JType.caption.copy(color = if (color == J.warm) J.warm else J.textQuiet),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.padding(start = PageEdge, end = PageEdge, bottom = 4.dp),
    )
}

private fun since(at: Long): String {
    val d = Date(at)
    val today = DateFormat.getDateInstance(DateFormat.SHORT).format(Date())
    val day = DateFormat.getDateInstance(DateFormat.SHORT).format(d)
    val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(d)
    return if (day == today) time else "$day $time"
}

@Composable
private fun MonthBar(ym: YearMonth, onPrev: () -> Unit, onNext: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = PageEdge, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            ym.format(DateTimeFormatter.ofPattern("MMMM yyyy", Locale.getDefault())),
            style = JType.section,
            modifier = Modifier.weight(1f).semantics { heading() },
        )
        IconBtn(JIcons.Back, "Previous month", onPrev)
        IconBtn(JIcons.ChevronRight, "Next month", onNext)
    }
}

@Composable
private fun MonthGrid(ym: YearMonth, start: LocalDate, selected: LocalDate, today: LocalDate, events: List<CalendarEvent>, onPick: (LocalDate) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        Row(Modifier.fillMaxWidth()) {
            for (i in 0 until 7) {
                Text(
                    wd(DayOfWeek.MONDAY.plus(i.toLong())).take(2),
                    style = JType.caption,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f).padding(vertical = 4.dp),
                )
            }
        }
        for (w in 0 until 6) {
            Row(Modifier.fillMaxWidth()) {
                for (i in 0 until 7) {
                    val d = start.plusDays((w * 7 + i).toLong())
                    // Alarm entries stay out of the grid: a daily alarm would dot every day.
                    val list = eventsOn(events, d).filter { it.alarm == null }
                    DayCell(d, inMonth = YearMonth.from(d) == ym, isSelected = d == selected, isToday = d == today, list = list, onClick = { onPick(d) }, modifier = Modifier.weight(1f))
                }
            }
        }
        Spacer(Modifier.height(6.dp))
    }
    Hairline()
}

@Composable
private fun DayCell(d: LocalDate, inMonth: Boolean, isSelected: Boolean, isToday: Boolean, list: List<CalendarEvent>, onClick: () -> Unit, modifier: Modifier) {
    val label = buildString {
        append(d.format(DateTimeFormatter.ofPattern("EEEE d MMMM", Locale.getDefault())))
        if (isToday) append(", today")
        if (list.isNotEmpty()) append(", ${list.size} event${if (list.size > 1) "s" else ""}")
    }
    Column(
        modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .pressable(onClick, role = Role.Tab)
            .semantics {
                contentDescription = label
                selected = isSelected
            },
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier
                .padding(top = 4.dp)
                .size(32.dp)
                .clip(CircleShape)
                .background(if (isSelected) J.accent else Color.Transparent)
                .then(if (isToday && !isSelected) Modifier.border(1.5.dp, J.accent, CircleShape) else Modifier),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                "${d.dayOfMonth}",
                style = JType.small.copy(
                    color = when {
                        isSelected -> J.onAccent
                        isToday -> J.accent
                        inMonth -> J.text
                        else -> J.textFaint
                    },
                    fontWeight = if (isToday || isSelected) FontWeight.SemiBold else FontWeight.Normal,
                ),
            )
        }
        // Up to three dots: filled = Argus's, hollow = a linked calendar.
        Row(Modifier.height(8.dp).padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            for (e in list.take(3)) {
                val mine = e.editable || CalendarSync.isLocal(e.eventId)
                Box(
                    Modifier
                        .size(5.dp)
                        .clip(CircleShape)
                        .then(if (mine) Modifier.background(if (inMonth) J.accent else J.accent.copy(alpha = 0.4f)) else Modifier.border(1.dp, J.textQuiet, CircleShape)),
                )
            }
        }
    }
}

@Composable
private fun Agenda(selected: LocalDate, today: LocalDate, events: List<CalendarEvent>, pending: Set<String>, onOpen: (CalendarEvent) -> Unit) {
    val ctx = LocalContext.current
    // The picked day, then the next four weeks' days that have something on.
    val days = remember(selected, events) {
        (0L until 28L).map { selected.plusDays(it) }.mapNotNull { d ->
            val list = eventsOn(events, d)
            if (d == selected || list.isNotEmpty()) d to list else null
        }
    }
    val scroll = rememberLazyListState()
    LaunchedEffect(selected) { scroll.scrollToItem(0) }
    LazyColumn(state = scroll, contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp), modifier = Modifier.fadeEdges(top = scroll.canScrollBackward)) {
        for ((d, list) in days) {
            item(key = "h${d.toEpochDay()}") {
                val head = when (d) {
                    today -> "Today · ${dayText(d)}"
                    today.plusDays(1) -> "Tomorrow · ${dayText(d)}"
                    else -> d.format(DateTimeFormatter.ofPattern("EEEE d MMMM", Locale.getDefault()))
                }
                Text(
                    head,
                    style = JType.section.copy(fontSize = 16.sp, lineHeight = 22.sp),
                    modifier = Modifier.padding(start = PageEdge, end = PageEdge, top = 16.dp, bottom = 4.dp).semantics { heading() },
                )
            }
            if (list.isEmpty()) {
                item(key = "e${d.toEpochDay()}") {
                    Text("Nothing planned", style = JType.small.copy(color = J.textQuiet), modifier = Modifier.padding(start = PageEdge, bottom = 6.dp))
                }
            }
            items(list, key = { "${d.toEpochDay()}:${it.id}" }) { e ->
                val a = e.alarm
                if (a != null) AlarmRow(e, a, ctx, onOpen) else EventRow(e, d, ctx, (e.eventId ?: "") in pending, d == today, onOpen)
            }
        }
    }
}

@Composable
private fun EventRow(e: CalendarEvent, day: LocalDate, ctx: Context, pending: Boolean, isToday: Boolean, onOpen: (CalendarEvent) -> Unit) {
    val mine = e.editable || CalendarSync.isLocal(e.eventId)
    val now = System.currentTimeMillis()
    val past = isToday && !e.allDay && maxOf(e.end ?: e.start, e.start) < now
    val time = when {
        e.allDay -> "All day"
        e.due -> "Due\n${timeText(ctx, e.start)}"
        e.start.date() != day -> if (e.end != null && e.end.date() == day) "Until ${timeText(ctx, e.end)}" else "All day"
        e.end != null && e.end > e.start && e.end.date() == day -> "${timeText(ctx, e.start)}\n${timeText(ctx, e.end)}"
        else -> timeText(ctx, e.start)
    }
    Column(Modifier.fillMaxWidth()) {
    Hairline(Modifier.padding(start = PageEdge))
    Row(
        Modifier
            .fillMaxWidth()
            .pressable({ onOpen(e) })
            .semantics(mergeDescendants = true) {
                if (!mine) stateDescription = "Read-only, ${e.calendarName ?: "linked calendar"}"
                else if (pending) stateDescription = "Not on your PC yet"
            }
            .heightIn(min = 56.dp)
            .padding(start = PageEdge, end = PageEdge),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // A thin mark: Argus's own events in the accent, due items warm, linked calendars a hairline.
        Box(Modifier.width(2.dp).height(36.dp).background(if (e.due) J.warm else if (mine) J.accent else J.hairlineStrong))
        Text(
            time,
            style = JType.caption.copy(color = if (past) J.textQuiet else J.textDim),
            maxLines = 2,
            modifier = Modifier.width(96.dp).padding(start = 12.dp, end = 8.dp),
        )
        Column(Modifier.weight(1f).padding(vertical = 10.dp)) {
            Text(e.title, style = JType.body.copy(color = if (past) J.textDim else J.text), maxLines = 2, overflow = TextOverflow.Ellipsis)
            val meta = listOfNotNull(
                e.location?.takeIf { it.isNotBlank() },
                if (!mine) (e.calendarName ?: "Linked calendar") else null,
                if (e.repeat != null) describeRepeat(e.repeat, e.start.date()) else null,
            )
            if (meta.isNotEmpty()) Text(meta.joinToString(" · "), style = JType.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (!mine) Icon(JIcons.Lock, null, tint = J.textQuiet, modifier = Modifier.padding(start = 8.dp).size(14.dp))
        // Not on the PC yet: a hollow ring until it syncs.
        if (pending) Box(Modifier.padding(start = 8.dp).size(7.dp).clip(CircleShape).border(1.2.dp, J.warm.copy(alpha = 0.8f), CircleShape))
    }
    }
}

/**
 * Something Argus set to go off (a phone alarm, a PC reminder…): quieter than an event, with no tint or frame, a
 * small glyph and muted text. Gone by, cancelled or missed ones are dimmer; cancelled ones are struck through.
 */
@Composable
private fun AlarmRow(e: CalendarEvent, a: CalendarAlarmInfo, ctx: Context, onOpen: (CalendarEvent) -> Unit) {
    val now = System.currentTimeMillis()
    val cancelled = a.state == CalendarAlarmInfo.CANCELLED
    val over = cancelled || (a.state != CalendarAlarmInfo.PENDING && a.state != "paused") || e.start < now
    val ink = if (over) J.textQuiet else J.textDim
    val meta = listOfNotNull(AlarmWords.state(a), a.trigger?.takeIf { it.isNotBlank() }, a.repeat?.takeIf { it.isNotBlank() })
    Column(Modifier.fillMaxWidth()) {
    Hairline(Modifier.padding(start = PageEdge))
    Row(
        Modifier
            .fillMaxWidth()
            .pressable({ onOpen(e) })
            .semantics(mergeDescendants = true) { AlarmWords.state(a)?.let { stateDescription = it } }
            .heightIn(min = 48.dp)
            .padding(start = PageEdge, end = PageEdge),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Spacer(Modifier.width(2.dp))
        Text(timeText(ctx, e.start), style = JType.caption.copy(color = ink), modifier = Modifier.width(96.dp).padding(start = 12.dp, end = 8.dp))
        Icon(alarmGlyph(a), null, tint = ink, modifier = Modifier.size(14.dp))
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            Text(
                AlarmWords.title(a),
                style = JType.small.copy(color = ink, textDecoration = if (cancelled) TextDecoration.LineThrough else null),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (meta.isNotEmpty()) Text(meta.joinToString(" · "), style = JType.caption.copy(color = J.textQuiet), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
}

private fun alarmGlyph(a: CalendarAlarmInfo): ImageVector = if (a.onPhone || a.kind == "timer") JIcons.AlarmClock else JIcons.Bell

// ───────────────────────────── sheets ─────────────────────────────

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SheetFrame(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = J.elevated,
        shape = J.sheet,
        dragHandle = { Box(Modifier.padding(top = 10.dp, bottom = 6.dp).size(width = 32.dp, height = 3.dp).clip(J.r6).background(J.hairlineStrong)) },
        scrimColor = J.bg.copy(alpha = 0.6f),
    ) { content() }
}

@Composable
private fun FeedSheet(e: CalendarEvent, onDismiss: () -> Unit, onCopy: () -> Unit) {
    val ctx = LocalContext.current
    SheetFrame(onDismiss) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(JIcons.Lock, null, tint = J.textQuiet, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(8.dp))
                Text("${e.calendarName ?: "Linked calendar"} · read-only", style = JType.label)
            }
            Spacer(Modifier.height(12.dp))
            Text(e.title, style = JType.title, modifier = Modifier.semantics { heading() })
            Spacer(Modifier.height(10.dp))
            Text(spanText(ctx, e), style = JType.body.copy(color = J.textDim))
            e.location?.takeIf { it.isNotBlank() }?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, style = JType.small)
            }
            Spacer(Modifier.height(14.dp))
            Text("Linked calendars can be read but not changed here. An Argus copy can be edited and gets alerts.", style = JType.small)
            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SecondaryButton("Close", onDismiss, Modifier.weight(1f))
                PrimaryButton("Add a copy", onCopy, Modifier.weight(1f), icon = JIcons.Copy)
            }
        }
    }
}

/** An alarm entry: what it is, when, where it rings, and Cancel while it's still to go off. Never edited as an event. */
@Composable
private fun AlarmSheet(e: CalendarEvent, online: Boolean, pcName: String?, onDismiss: () -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val a = e.alarm ?: return
    var busy by remember { mutableStateOf(false) }
    val canCancel = with(AlarmWords) { a.cancellable }

    fun cancel() {
        if (busy) return
        busy = true
        view.haptic(Haptic.TICK)
        scope.launch {
            val text = try {
                if (a.onPhone) {
                    val res = g.client.rpc(AlarmWords.cancelMethod(a), buildJsonObject { put("id", a.id) }, 20_000)
                    res?.let { runCatching { WireJson.decodeFromJsonElement(AlarmsCancelResult.serializer(), it) }.getOrNull() }?.text
                        ?.takeIf { it.isNotBlank() } ?: "Cancelled."
                } else {
                    // timers.cancel, through the store so the home screen's list stays in step.
                    g.store.cancelTimer(a.id)
                    "Cancelled ${AlarmWords.title(a)}."
                }
            } catch (x: Exception) {
                "Couldn't cancel it: ${x.message ?: "the PC didn't answer"}"
            }
            g.assistant.notice(text)
            busy = false
            onDismiss()
        }
    }

    SheetFrame(onDismiss) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(alarmGlyph(a), null, tint = J.textQuiet, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(8.dp))
                Text(AlarmWords.kind(a.kind), style = JType.label)
            }
            Spacer(Modifier.height(12.dp))
            Text(
                a.label.ifBlank { AlarmWords.kind(a.kind) },
                style = JType.title.copy(textDecoration = if (a.state == CalendarAlarmInfo.CANCELLED) TextDecoration.LineThrough else null),
                modifier = Modifier.semantics { heading() },
            )
            Spacer(Modifier.height(10.dp))
            Text("${dayText(e.start.date())}, ${timeText(ctx, e.start)}", style = JType.body.copy(color = J.textDim))
            val lines = listOfNotNull(
                AlarmWords.state(a),
                a.trigger?.takeIf { it.isNotBlank() }?.replaceFirstChar { it.uppercase() },
                a.repeat?.takeIf { it.isNotBlank() }?.replaceFirstChar { it.uppercase() },
                if (a.onPhone) a.device?.takeIf { it.isNotBlank() }?.let { "On $it" } else null,
            )
            for (l in lines) {
                Spacer(Modifier.height(4.dp))
                Text(l, style = JType.small)
            }
            Spacer(Modifier.height(14.dp))
            Text(AlarmWords.where(a), style = JType.small)
            if (canCancel && !online) {
                Spacer(Modifier.height(8.dp))
                Text("Cancelling it needs ${pcName ?: "your PC"}, which is out of reach.", style = JType.small.copy(color = J.warm))
            }
            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SecondaryButton("Close", onDismiss, Modifier.weight(1f))
                if (canCancel) {
                    DangerButton(if (busy) "Cancelling…" else "Cancel it", ::cancel, Modifier.weight(1f), enabled = online && !busy)
                }
            }
        }
    }
}

private fun spanText(ctx: Context, e: CalendarEvent): String {
    val d = e.start.date()
    if (e.allDay) {
        val last = endOf(e).date().minusDays(1)
        return if (!last.isAfter(d)) "${dayText(d)}, all day" else "${dayText(d)} – ${dayText(last)}"
    }
    val s = "${dayText(d)}, ${timeText(ctx, e.start)}"
    val end = e.end ?: return s
    if (end <= e.start) return s
    return if (end.date() == d) "$s – ${timeText(ctx, end)}" else "$s – ${dayText(end.date())}, ${timeText(ctx, end)}"
}

private enum class RepeatKind(val label: String) {
    NONE("Doesn't repeat"), DAILY("Daily"), WEEKDAYS("Weekdays"), WEEKLY("Weekly"), BIWEEKLY("Every 2 weeks"),
    MONTHLY("Monthly"), MONTHLY_NTH("Monthly (weekday)"), YEARLY("Yearly"), CUSTOM("Custom"),
}

private fun kindOf(r: CalendarRepeat?): RepeatKind {
    r ?: return RepeatKind.NONE
    val iv = r.interval ?: 1
    return when (r.freq) {
        "daily" -> if (iv == 1) RepeatKind.DAILY else RepeatKind.CUSTOM
        "weekly" -> when {
            iv == 1 && r.days?.toSet() == setOf(1, 2, 3, 4, 5) -> RepeatKind.WEEKDAYS
            (r.days?.size ?: 1) > 1 -> RepeatKind.CUSTOM
            iv == 1 -> RepeatKind.WEEKLY
            iv == 2 -> RepeatKind.BIWEEKLY
            else -> RepeatKind.CUSTOM
        }
        "monthly" -> if (iv != 1) RepeatKind.CUSTOM else if (r.nth != null) RepeatKind.MONTHLY_NTH else RepeatKind.MONTHLY
        else -> if (iv == 1) RepeatKind.YEARLY else RepeatKind.CUSTOM
    }
}

private fun repeatOf(k: RepeatKind, start: LocalDate, original: CalendarRepeat?): CalendarRepeat? {
    val r = when (k) {
        RepeatKind.NONE -> return null
        RepeatKind.DAILY -> CalendarRepeat("daily")
        RepeatKind.WEEKDAYS -> CalendarRepeat("weekly", days = listOf(1, 2, 3, 4, 5))
        RepeatKind.WEEKLY -> CalendarRepeat("weekly", days = listOf(start.dayOfWeek.value % 7))
        RepeatKind.BIWEEKLY -> CalendarRepeat("weekly", interval = 2, days = listOf(start.dayOfWeek.value % 7))
        RepeatKind.MONTHLY -> CalendarRepeat("monthly")
        RepeatKind.MONTHLY_NTH -> CalendarRepeat("monthly", nth = nthOf(start))
        RepeatKind.YEARLY -> CalendarRepeat("yearly")
        RepeatKind.CUSTOM -> return original
    }
    // The same kind as before keeps its end (until / count).
    return if (original != null && kindOf(original) == k) r.copy(until = original.until, count = original.count) else r
}

private fun sameRepeat(a: CalendarRepeat?, b: CalendarRepeat?): Boolean {
    fun n(r: CalendarRepeat?) = r?.let { listOf(it.freq, it.interval ?: 1, it.days?.sorted() ?: emptyList<Int>(), it.nth ?: 0, it.until ?: "", it.count ?: 0) }
    return n(a) == n(b)
}

private val ALERTS = listOf(-1 to "None", 0 to "At start", 5 to "5 min", 15 to "15 min", 30 to "30 min", 60 to "1 hour", 1440 to "1 day")

/**
 * The alert chip the event sheet opens on (-1 = None). An event being edited shows its own: one with none opens on
 * None (it opened on the new-event default, 15 min, so any edit quietly gave it a 15-minute alert).
 */
internal fun initialAlert(editing: CalendarEvent?, allDay: Boolean): Int =
    if (editing != null) editing.alerts?.firstOrNull() ?: -1 else if (allDay) -1 else 15

@Composable
private fun EventSheet(editing: CalendarEvent?, copy: CalendarEvent?, day: LocalDate, onDismiss: () -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val view = LocalView.current
    val src = editing ?: copy
    val init = remember {
        val now = LocalDateTime.now(zone)
        val s: LocalDateTime = src?.start?.dateTime() ?: if (day == now.toLocalDate()) now.withMinute(0).withSecond(0).withNano(0).plusHours(1) else day.atTime(9, 0)
        val allDay = src?.allDay ?: false
        val e: LocalDateTime = src?.end?.takeIf { it > src.start }?.dateTime() ?: if (allDay) s.toLocalDate().plusDays(1).atStartOfDay() else s.plusHours(1)
        Triple(s, e, allDay)
    }
    var title by remember { mutableStateOf(src?.title.orEmpty()) }
    var allDay by remember { mutableStateOf(init.third) }
    var start by remember { mutableStateOf(init.first) }
    // All-day: the last day (inclusive); timed: the end.
    var end by remember { mutableStateOf(if (init.third) init.second.minusDays(1) else init.second) }
    var repeat by remember { mutableStateOf(if (editing != null) kindOf(editing.repeat) else RepeatKind.NONE) }
    var alert by remember { mutableStateOf(initialAlert(editing, init.third)) }
    var location by remember { mutableStateOf(src?.location.orEmpty()) }
    var notes by remember { mutableStateOf(src?.notes.orEmpty()) }
    var asking by remember { mutableStateOf<String?>(null) } // "save" | "delete"

    val startMs = if (allDay) start.toLocalDate().ms() else start.ms()
    val endMs = if (allDay) end.toLocalDate().plusDays(1).ms() else end.ms()
    val newRepeat = repeatOf(repeat, start.toLocalDate(), editing?.repeat)
    val repeatChanged = editing != null && !sameRepeat(newRepeat, editing.repeat)
    val error = when {
        title.isBlank() -> null
        endMs <= startMs -> "The end is before the start."
        else -> null
    }

    fun moveStart(to: LocalDateTime) {
        val len = java.time.Duration.between(start, end)
        start = to
        end = to.plus(len)
    }

    fun fields(): CalFields {
        val alerts = if (alert < 0) emptyList() else listOf(alert)
        if (editing == null) {
            return CalFields(title.trim(), startMs, endMs, allDay, location.trim(), notes.trim(), alerts, newRepeat)
        }
        val curEnd = editing.end ?: if (editing.allDay) editing.start + 86_400_000L else editing.start + 3_600_000L
        val timeChanged = startMs != editing.start || endMs != curEnd || allDay != editing.allDay
        return CalFields(
            title = title.trim().takeIf { it != editing.title },
            start = if (timeChanged) startMs else null,
            end = if (timeChanged) endMs else null,
            allDay = allDay.takeIf { it != editing.allDay },
            location = location.trim().takeIf { it != editing.location.orEmpty() },
            notes = notes.trim().takeIf { it != editing.notes.orEmpty() },
            alerts = alerts.takeIf { (editing.alerts?.firstOrNull() ?: -1) != alert },
            repeat = if (repeatChanged) newRepeat else null,
            stopRepeat = repeatChanged && newRepeat == null,
        )
    }

    fun save(scope: String?) {
        if (title.isBlank() || error != null) return
        view.haptic(Haptic.SUCCESS)
        val f = fields()
        if (editing == null) g.calendar.create(f)
        else {
            if (f == CalFields()) return onDismiss()
            if (editing.repeat != null && scope == null) {
                asking = "save"
                return
            }
            g.calendar.update(editing, scope, f)
        }
        onDismiss()
    }

    fun delete(scope: String?) {
        val e = editing ?: return
        if (e.repeat != null && scope == null) {
            asking = "delete"
            return
        }
        view.haptic(Haptic.TICK)
        g.calendar.delete(e, scope)
        g.assistant.notice("Deleted ${e.title}.")
        onDismiss()
    }

    SheetFrame(onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 20.dp),
        ) {
            Text(
                when {
                    editing != null -> "Edit event"
                    copy != null -> "Argus copy"
                    else -> "New event"
                },
                style = JType.title,
                modifier = Modifier.semantics { heading() },
            )
            Spacer(Modifier.height(10.dp))
            val q = asking
            if (q != null) {
                val e = editing!!
                Text(if (q == "delete") "Delete “${e.title}”, which repeats?" else "“${e.title}” repeats. Change which events?", style = JType.title)
                if (q == "save" && repeatChanged) {
                    Spacer(Modifier.height(8.dp))
                    Text("A new repeat applies to the series, so it can't be set on one event.", style = JType.small)
                }
                Spacer(Modifier.height(18.dp))
                val color = if (q == "delete") J.danger else J.accent
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (!(q == "save" && repeatChanged)) {
                        PrimaryButton("This event", { if (q == "save") save(CalScope.ONE) else delete(CalScope.ONE) }, Modifier.fillMaxWidth(), color = color)
                    }
                    SecondaryButton("This and following", { if (q == "save") save(CalScope.FOLLOWING) else delete(CalScope.FOLLOWING) }, Modifier.fillMaxWidth())
                    SecondaryButton("All events", { if (q == "save") save(CalScope.ALL) else delete(CalScope.ALL) }, Modifier.fillMaxWidth())
                    SecondaryButton("Back", { asking = null }, Modifier.fillMaxWidth(), color = J.textDim)
                }
                return@Column
            }

            Field(title, { title = it }, "Title", big = true, ime = androidx.compose.ui.text.input.ImeAction.Done)
            Spacer(Modifier.height(12.dp))
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(J.r6).pressable({
                    allDay = !allDay
                    if (!allDay && !end.isAfter(start)) end = start.plusHours(1)
                    if (allDay && end.toLocalDate().isBefore(start.toLocalDate())) end = start
                }, role = Role.Switch).padding(vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("All day", style = JType.body, modifier = Modifier.weight(1f))
                Switch(
                    allDay, null,
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = J.onAccent, checkedTrackColor = J.accent, checkedBorderColor = J.accent,
                        uncheckedThumbColor = J.textDim, uncheckedTrackColor = Color.Transparent, uncheckedBorderColor = J.lineControl,
                    ),
                )
            }
            Spacer(Modifier.height(6.dp))
            WhenRow("Starts", start, allDay, onDate = { d -> moveStart(d.atTime(start.toLocalTime())) }, onTime = { t -> moveStart(start.toLocalDate().atTime(t)) })
            WhenRow("Ends", end, allDay, onDate = { d -> end = d.atTime(end.toLocalTime()) }, onTime = { t -> end = end.toLocalDate().atTime(t) })
            error?.let {
                Text(it, style = JType.small.copy(color = J.danger), modifier = Modifier.padding(top = 4.dp))
            }

            Spacer(Modifier.height(14.dp))
            Label(JIcons.Repeat, "Repeat")
            val sd = start.toLocalDate()
            Chips(
                RepeatKind.entries.filter { it != RepeatKind.CUSTOM || repeat == RepeatKind.CUSTOM }.map { k ->
                    k to when (k) {
                        RepeatKind.WEEKLY -> "Weekly on ${wd(sd.dayOfWeek)}"
                        RepeatKind.MONTHLY -> "Monthly on day ${sd.dayOfMonth}"
                        RepeatKind.MONTHLY_NTH -> "Monthly on the ${ordinal(nthOf(sd))} ${wd(sd.dayOfWeek)}"
                        RepeatKind.CUSTOM -> describeRepeat(editing?.repeat, sd)
                        else -> k.label
                    }
                },
                repeat,
            ) { repeat = it }

            Spacer(Modifier.height(14.dp))
            Label(JIcons.Bell, "Alert")
            Chips(ALERTS.map { it.first to (if (allDay && it.first in 0..1439) "${it.second} (9:00)" else it.second) } + listOfNotNull(if (ALERTS.none { it.first == alert }) alert to "$alert min" else null), alert) { alert = it }

            Spacer(Modifier.height(14.dp))
            Field(location, { location = it }, "Location", ime = androidx.compose.ui.text.input.ImeAction.Next)
            Spacer(Modifier.height(10.dp))
            Field(notes, { notes = it }, "Notes", single = false)

            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                if (editing != null) {
                    IconBtn(JIcons.Trash, "Delete", { delete(null) }, tint = J.danger, size = 48.dp)
                }
                SecondaryButton("Cancel", onDismiss, Modifier.weight(1f))
                PrimaryButton(if (editing != null) "Save" else "Add", { save(null) }, Modifier.weight(1f), enabled = title.isNotBlank() && error == null)
            }
        }
    }
}

@Composable
private fun Label(icon: ImageVector, text: String) {
    Row(Modifier.padding(bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, tint = J.textQuiet, modifier = Modifier.size(14.dp))
        Spacer(Modifier.width(8.dp))
        Text(text, style = JType.label)
    }
}

@Composable
private fun <T> Chips(options: List<Pair<T, String>>, value: T, onPick: (T) -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((v, label) in options) {
            val on = v == value
            Box(
                Modifier
                    .heightIn(min = 48.dp)
                    .clip(J.r6)
                    .border(if (on) 1.5.dp else 1.dp, if (on) J.accent else J.lineControl, J.r6)
                    .pressable({ onPick(v) }, role = Role.RadioButton)
                    .semantics { selected = on }
                    .padding(horizontal = 14.dp),
                contentAlignment = Alignment.Center,
            ) { Text(label, style = JType.small.copy(color = if (on) J.text else J.textDim), maxLines = 1) }
        }
    }
}

@Composable
private fun WhenRow(label: String, at: LocalDateTime, allDay: Boolean, onDate: (LocalDate) -> Unit, onTime: (LocalTime) -> Unit) {
    val ctx = LocalContext.current
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = JType.small, modifier = Modifier.width(64.dp))
        Pill(at.toLocalDate().format(DateTimeFormatter.ofPattern("EEE d MMM yyyy", Locale.getDefault())), "$label date", Modifier.weight(1f)) {
            DatePickerDialog(ctx, { _, y, m, d -> onDate(LocalDate.of(y, m + 1, d)) }, at.year, at.monthValue - 1, at.dayOfMonth).show()
        }
        if (!allDay) {
            Spacer(Modifier.width(8.dp))
            Pill(timeText(ctx, at.ms()), "$label time", Modifier.width(104.dp)) {
                TimePickerDialog(ctx, { _, h, m -> onTime(LocalTime.of(h, m)) }, at.hour, at.minute, android.text.format.DateFormat.is24HourFormat(ctx)).show()
            }
        }
    }
}

@Composable
private fun Pill(text: String, description: String, modifier: Modifier, onClick: () -> Unit) {
    Box(
        modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .pressable(onClick)
            .semantics { contentDescription = "$description, $text" }
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.CenterStart,
    ) { Text(text, style = JType.body.copy(fontSize = 15.sp), maxLines = 1) }
}

@Composable
private fun Field(
    value: String,
    onValue: (String) -> Unit,
    placeholder: String,
    big: Boolean = false,
    single: Boolean = true,
    /** The keyboard's key. Title: Done (dates and times come next, not a box). Location: Next, on to Notes. */
    ime: androidx.compose.ui.text.input.ImeAction = androidx.compose.ui.text.input.ImeAction.Default,
) {
    // Focused, the whole box comes into view once the keyboard is up (the text field alone only keeps its cursor
    // line in view, so Notes sat under the keyboard but for one line).
    val bring = remember { androidx.compose.foundation.relocation.BringIntoViewRequester() }
    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(focused) {
        if (!focused) return@LaunchedEffect
        delay(350)
        bring.bringIntoView()
    }
    Box(
        Modifier
            .fillMaxWidth()
            .bringIntoViewRequester(bring)
            .onFocusChanged { focused = it.hasFocus }
            .heightIn(min = if (single) 52.dp else 88.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .padding(horizontal = 14.dp, vertical = 14.dp),
    ) {
        val style = if (big) JType.title else JType.body
        if (value.isEmpty()) Text(placeholder, style = style.copy(color = J.textQuiet))
        BasicTextField(
            value = value,
            onValueChange = { onValue(it.take(if (single) 300 else 4000)) },
            textStyle = style,
            cursorBrush = SolidColor(J.accent),
            singleLine = single,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ime),
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = placeholder },
        )
    }
}
