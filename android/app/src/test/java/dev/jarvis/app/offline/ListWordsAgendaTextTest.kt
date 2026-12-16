package dev.jarvis.app.offline

import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ListWordsAgendaTextTest {
    private val shopping = UserList("l1", "Shopping", items = listOf(UserListItem("i1", "Milk"), UserListItem("i2", "Eggs", done = true), UserListItem("i3", "Mac and cheese")))
    private val todo = UserList("l2", "To-do", items = listOf(UserListItem("i4", "Call the bank")))

    private fun one(t: ListWords.Target): UserList {
        assertTrue("$t", t is ListWords.Target.One)
        return (t as ListWords.Target.One).list
    }

    @Test
    fun findsTheList() {
        assertEquals("l1", one(ListWords.target("shopping", listOf(shopping, todo))).id)
        assertEquals("l1", one(ListWords.target("groceries", listOf(shopping, todo))).id)
        assertEquals("l2", one(ListWords.target("to-do", listOf(shopping, todo))).id)
        assertEquals("l2", one(ListWords.target("todo", listOf(shopping, todo))).id)
        assertEquals("l1", one(ListWords.target(null, listOf(shopping))).id)
        assertEquals(ListWords.Target.Ask("Which list: Shopping or To-do?"), ListWords.target(null, listOf(shopping, todo)))
        assertEquals(ListWords.Target.None, ListWords.target("camping", listOf(shopping, todo)))
    }

    @Test
    fun findsTheItem() {
        assertEquals("i1", ListWords.item("milk", shopping)?.id)
        assertEquals("i3", ListWords.item("mac and cheese", shopping)?.id)
        assertNull(ListWords.item("eggs", shopping)) // already ticked off
        assertEquals("i2", ListWords.item("eggs", shopping, includeDone = true)?.id)
        assertNull(ListWords.item("bread", shopping))
    }

    private val zone = ZoneId.of("Europe/London")
    private fun at(d: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 11, d, h, m).atZone(zone).toInstant().toEpochMilli()
    private val now = at(22, 10)
    private val items = listOf(
        AgendaText.Item("Gym", at(22, 7), at(22, 8)),
        AgendaText.Item("Dentist", at(22, 14, 30), at(22, 15)),
        AgendaText.Item("Holiday", LocalDate.of(2026, 11, 22).atStartOfDay(zone).toInstant().toEpochMilli(), null, allDay = true),
        AgendaText.Item("Call Sam", at(22, 17), reminder = true),
        AgendaText.Item("Standup", at(23, 9, 15), at(23, 9, 30)),
    )

    @Test
    fun today() {
        assertEquals(
            "Today: Holiday (all day) and Dentist at 2:30 pm. Reminders: Call Sam at 5 pm.",
            AgendaText.day(items, LocalDate.of(2026, 11, 22), now, zone, h24 = false),
        )
    }

    @Test
    fun tomorrowAndEmptyDays() {
        assertEquals("Tomorrow: Standup at 9:15 am.", AgendaText.day(items, LocalDate.of(2026, 11, 23), now, zone, false))
        assertEquals("Nothing on tomorrow.", AgendaText.day(emptyList(), LocalDate.of(2026, 11, 23), now, zone, false))
        assertEquals("Nothing else today.", AgendaText.day(items.take(1), LocalDate.of(2026, 11, 22), now, zone, false))
        assertEquals("Tomorrow: Standup at 9:15.", AgendaText.day(items, LocalDate.of(2026, 11, 23), now, zone, true))
    }

    @Test
    fun onlyRemindersToday() {
        assertEquals("Today, reminders: Call Sam at 5 pm.", AgendaText.day(items.filter { it.reminder }, LocalDate.of(2026, 11, 22), now, zone, false))
    }

    @Test
    fun whatIsOnNow() {
        assertEquals("Today: Dentist until 3 pm.", AgendaText.day(items.drop(1).take(1), LocalDate.of(2026, 11, 22), at(22, 14, 45), zone, false))
    }

    @Test
    fun next() {
        assertEquals("Next: Dentist, today at 2:30 pm.", AgendaText.next(items, now, zone, false))
        assertEquals("Next: Reminder: Call Sam, today at 5 pm.", AgendaText.next(items, at(22, 16), zone, false))
        assertEquals("Next: Standup, tomorrow at 9:15 am.", AgendaText.next(items, at(22, 18), zone, false))
        assertEquals("Nothing coming up.", AgendaText.next(items, at(24, 0), zone, false))
    }
}
