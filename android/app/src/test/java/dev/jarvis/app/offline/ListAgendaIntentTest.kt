package dev.jarvis.app.offline

import dev.jarvis.app.offline.PhoneIntent.Agenda
import dev.jarvis.app.offline.PhoneIntent.ListAdd
import dev.jarvis.app.offline.PhoneIntent.ListRead
import dev.jarvis.app.offline.PhoneIntent.ListRemove
import java.time.LocalDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ListAgendaIntentTest {
    private val now = LocalDateTime.of(2026, 11, 22, 10, 0)
    private fun p(s: String) = IntentParser.parse(s, now)

    private fun add(s: String): ListAdd = p(s).let { assertTrue("$s → $it", it is ListAdd); it as ListAdd }
    private fun remove(s: String): ListRemove = p(s).let { assertTrue("$s → $it", it is ListRemove); it as ListRemove }

    @Test
    fun addsToANamedList() {
        val a = add("add milk to shopping")
        assertEquals(listOf("Milk"), a.items)
        assertEquals("shopping", a.list)
        assertFalse(a.saidList)

        val b = add("Add eggs and bread to my shopping list")
        assertEquals(listOf("Eggs", "Bread"), b.items)
        assertEquals("shopping", b.list)
        assertTrue(b.saidList)
        assertEquals("Eggs and bread", b.whole)
    }

    @Test
    fun addsSeveralThings() {
        assertEquals(listOf("Eggs", "Milk", "Bread"), add("jarvis, put eggs, milk and bread on the grocery list please").items)
        assertEquals(listOf("Milk"), add("add some milk to the list").items)
        assertEquals(null, add("add some milk to the list").list)
        assertEquals("to-do", add("add call the bank to my to-do list").list)
        assertEquals(listOf("Call the bank"), add("add call the bank to my to-do list").items)
    }

    @Test
    fun takesThingsOff() {
        val a = remove("take milk off the list")
        assertEquals(listOf("milk"), a.items)
        assertEquals(null, a.list)
        assertFalse(a.done)

        val b = remove("cross eggs off my shopping list")
        assertEquals("shopping", b.list)
        assertTrue(b.done)

        val c = remove("remove bread and milk from shopping")
        assertEquals(listOf("bread", "milk"), c.items)
        assertEquals("shopping", c.list)
        assertFalse(c.done)

        assertTrue(remove("tick off milk").done)
        assertEquals(null, remove("tick off milk").list)
        assertTrue(remove("cross milk off").done)
    }

    @Test
    fun readsALIst() {
        assertEquals(ListRead("shopping"), p("what's on my shopping list"))
        assertEquals(ListRead(null), p("what's on the list"))
        assertEquals(ListRead("to-do"), p("read me my to-do list"))
    }

    @Test
    fun leavesOtherThingsAlone() {
        // Not lists: these must not be taken for list requests.
        assertFalse(p("add milk to my calendar") is ListAdd)
        assertFalse(p("add dentist to my calendar") is ListAdd)
        assertTrue(p("add a reminder to buy milk at 5") is PhoneIntent.Remind)
        assertTrue(p("remove the alarm") is PhoneIntent.CancelAlarm)
        assertFalse(p("take the day off") is ListRemove)
        assertTrue(p("text mom add milk to the list") is PhoneIntent.Text)
        assertTrue(p("set a timer for 5 minutes") is PhoneIntent.SetTimer)
    }

    @Test
    fun agendaForToday() {
        for (s in listOf(
            "what's on today", "what's on for today", "whats happening today", "what do I have today",
            "what's my day look like", "how's my day", "what's on my calendar", "what's on my calendar today",
            "what's my schedule", "anything on today", "what does today look like",
        )) assertEquals(s, Agenda(AgendaSpan.TODAY), p(s))
    }

    @Test
    fun agendaForTomorrow() {
        for (s in listOf(
            "what's tomorrow", "what's on tomorrow", "what's on for tomorrow", "what do I have tomorrow",
            "what's my schedule tomorrow", "what's tomorrow look like", "what does tomorrow look like",
        )) assertEquals(s, Agenda(AgendaSpan.TOMORROW), p(s))
    }

    @Test
    fun agendaNext() {
        for (s in listOf("what's next", "what's up next", "what's coming up", "what's my next meeting", "when's my next appointment")) {
            assertEquals(s, Agenda(AgendaSpan.NEXT), p(s))
        }
    }

    @Test
    fun agendaLeavesTheDateAndWeatherAlone() {
        assertEquals(PhoneIntent.DateToday, p("what's today"))
        assertEquals(PhoneIntent.DateToday, p("what's the date"))
        assertFalse(p("what's the weather tomorrow") is Agenda)
        assertFalse(p("what's on TV tonight") is Agenda)
    }
}
