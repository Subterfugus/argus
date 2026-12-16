package dev.jarvis.app.net

import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ListsTest {
    @Test
    fun listsUpdatedDecodes() {
        val lists = WireJson.decodeFromString(
            ListSerializer(UserList.serializer()),
            """[{"id":"ls_1","name":"Shopping","createdAt":1,"updatedAt":2,"items":[{"id":"li_1","text":"Milk","done":false,"createdAt":1},{"id":"li_2","text":"Eggs","done":true,"createdAt":1,"doneAt":5,"extra":"ignored"}]}]""",
        )
        assertEquals("Shopping", lists[0].name)
        assertEquals(listOf("Milk", "Eggs"), lists[0].items.map { it.text })
        assertTrue(lists[0].items[1].done)
        assertNull(lists[0].items[0].doneAt)
    }

    @Test
    fun checklistShowsTheLiveListWhenThePhoneHasIt() {
        val snap = listOf(ChecklistRow("li_1", "Milk", null, false), ChecklistRow("li_2", "Eggs", null, false))
        assertEquals(snap, checklistRows(snap, null))
        val live = UserList("ls_1", "Shopping", items = listOf(UserListItem("li_2", "Eggs", done = true), UserListItem("li_3", "Bread")))
        val rows = checklistRows(snap, live)
        assertEquals(listOf("Eggs" to true, "Bread" to false), rows.map { it.text to it.done })
        assertEquals("li_3", rows[1].id)
    }
}
