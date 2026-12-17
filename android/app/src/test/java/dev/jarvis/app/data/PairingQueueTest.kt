package dev.jarvis.app.data

import dev.jarvis.app.calendar.CalKind
import dev.jarvis.app.calendar.CalOp
import dev.jarvis.app.calendar.CalState
import dev.jarvis.app.lists.ListOp
import dev.jarvis.app.lists.ListsState
import dev.jarvis.app.lists.OpKind
import org.junit.Assert.*
import org.junit.Test

class PairingQueueTest {
    @Test
    fun `host and name changes keep the pairing but a new token or certificate does not`() {
        val a = Pairing("desk", listOf("host"), 1000, "pin", "secret", 1)
        assertEquals(a.owner, a.copy(desktopName = "other", hosts = emptyList(), lastHost = "new").owner)
        assertNotEquals(a.owner, a.copy(token = "new").owner)
        assertNotEquals(a.owner, a.copy(fp = "other").owner)
        assertFalse(a.owner.contains(a.token))
    }

    private fun <T> exercise(empty: T, pending: T) {
        var owner: String? = "A"
        val disk = mutableMapOf("state" to pending) // legacy data, without an owner
        fun open() = PairingQueue({ owner }, { key -> disk[key] ?: empty }, { key, value, _ -> disk[key] = value }, { disk.keys })
        val queue = open()
        assertEquals(empty, queue.state.value)
        queue.update { pending }
        assertEquals(pending, open().snapshot("A"))
        owner = null
        queue.select()
        assertEquals(empty, queue.state.value)
        queue.update { pending } // unpaired
        owner = "B"
        assertNull(queue.snapshot("A"))
        assertEquals(empty, queue.snapshot("B"))
        assertEquals(empty, open().snapshot("B"))
        queue.update("A") { pending } // late reply
        assertEquals(empty, queue.snapshot("B"))
        owner = "A"
        assertEquals(pending, open().snapshot("A"))
        assertEquals(pending, disk["state"])
        val review = queue.held()
        assertEquals(pending, review["state"])
        assertEquals(pending, review["state:local"])
        assertFalse("active queue excluded", "state:A" in review)
        queue.discard("state", pending, empty)
        queue.discard("state:A", pending, empty)
        assertEquals(empty, disk["state"])
        assertEquals(pending, open().snapshot("A"))
    }

    @Test
    fun `offline list edits stay with the original PC across a restart`() {
        exercise(ListsState(), ListsState(ops = listOf(ListOp("op", OpKind.CREATE, "list", name = "A", at = 1))))
    }

    @Test
    fun `offline calendar edits stay with the original PC across a restart`() {
        exercise(CalState(), CalState(ops = listOf(CalOp("op", CalKind.DELETE, "event", at = 1))))
    }
}
