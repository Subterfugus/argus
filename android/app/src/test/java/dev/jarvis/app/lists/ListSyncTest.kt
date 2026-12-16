package dev.jarvis.app.lists

import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem
import dev.jarvis.app.net.WireJson
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ListSyncTest {
    private var n = 0
    private fun id() = "op${++n}"

    private val shop = UserList(
        id = "ls_shop",
        name = "Shopping",
        createdAt = 1,
        updatedAt = 1,
        items = listOf(
            UserListItem("li_milk", "Milk", false, 1, updatedAt = 100),
            UserListItem("li_eggs", "Eggs", true, 1, doneAt = 50, updatedAt = 50),
        ),
    )
    private val base = ListsState(server = listOf(shop), loaded = true)

    private fun add(s: ListsState, text: String, list: String = "ls_shop", at: Long = 1000) =
        ListSync.enqueue(s, ListOp(id(), OpKind.ADD, list, itemId = ListSync.LOCAL + id(), text = text, at = at))
    private fun done(s: ListsState, item: String, d: Boolean, at: Long = 1000, inFlight: String? = null) =
        ListSync.enqueue(s, ListOp(id(), OpKind.DONE, "ls_shop", itemId = item, done = d, at = at), inFlight)
    private fun text(s: ListsState, item: String, t: String, at: Long = 1000) =
        ListSync.enqueue(s, ListOp(id(), OpKind.TEXT, "ls_shop", itemId = item, text = t, at = at))
    private fun remove(s: ListsState, item: String, at: Long = 1000) =
        ListSync.enqueue(s, ListOp(id(), OpKind.REMOVE, "ls_shop", itemId = item, at = at))

    private fun items(s: ListsState, list: String = "ls_shop") = ListSync.view(s).first { it.id == list }.items

    // ── the view: server copy + queued changes ──

    @Test fun viewAppliesQueuedChangesOnTopOfTheSavedCopy() {
        var s = add(base, "Bread")
        s = done(s, "li_milk", true)
        s = text(s, "li_eggs", "Free-range eggs")
        val v = items(s)
        assertEquals(listOf("Milk", "Free-range eggs", "Bread"), v.map { it.text })
        assertEquals(listOf(true, true, false), v.map { it.done })
        assertEquals(base.server, s.server) // the server copy itself is untouched until the PC answers
    }

    @Test fun addMirrorsCoresDuplicateRules() {
        // Open already: not queued at all.
        assertEquals(base, add(base, "milk"))
        assertEquals(base, add(base, "  Milk. "))
        // Ticked: queued, and shown as put back (core reopens it rather than adding a second).
        val s = add(base, "eggs")
        assertEquals(1, s.ops.size)
        assertEquals(listOf("Milk", "Eggs"), items(s).map { it.text })
        assertFalse(items(s)[1].done)
        // Blank text: nothing.
        assertEquals(base, add(base, "   "))
    }

    // ── de-duplication ──

    @Test fun aNewerTickReplacesTheOlderOneAndAReturnToThePcsStateIsDropped() {
        var s = done(base, "li_milk", true, at = 1)
        s = done(s, "li_milk", false, at = 2)
        assertTrue("tick then untick = nothing to send", s.ops.isEmpty())
        s = done(base, "li_milk", true, at = 1)
        s = done(s, "li_milk", false, at = 2)
        s = done(s, "li_milk", true, at = 3)
        assertEquals(1, s.ops.size)
        assertEquals(3L, s.ops[0].at)
    }

    @Test fun editsCoalesceAndAnEditBackToTheOriginalIsDropped() {
        var s = text(base, "li_milk", "Oat milk")
        s = text(s, "li_milk", "Soy milk")
        assertEquals(listOf("Soy milk"), s.ops.map { it.text })
        s = text(s, "li_milk", "Milk")
        assertTrue(s.ops.isEmpty())
    }

    @Test fun phoneMadeItemsFoldIntoTheirAdd() {
        var s = add(base, "Bread")
        val local = s.ops[0].itemId!!
        s = text(s, local, "Rye bread")
        assertEquals(1, s.ops.size)
        assertEquals("Rye bread", s.ops[0].text)
        // Unticking a new item is a no-op; ticking it is queued after the add.
        assertEquals(s, done(s, local, false))
        s = done(s, local, true)
        assertEquals(listOf(OpKind.ADD, OpKind.DONE), s.ops.map { it.kind })
        // Removing it before it reached the PC: as if it never existed.
        s = remove(s, local)
        assertTrue(s.ops.isEmpty())
        assertEquals(listOf("Milk", "Eggs"), items(s).map { it.text })
    }

    @Test fun anAddWhoseAnswerWasLostIsNeverRewrittenOrDropped() {
        // Sent, and no answer came (a timeout on poor signal): it may be on the PC already.
        var s = add(base, "Bread")
        val local = s.ops[0].itemId!!
        s = ListSync.sending(s, (ListSync.next(s) as ListSync.Step.Send).op.id)
        assertTrue(s.ops.single().sent)
        // Renamed: queued after the add, not folded into it (sent again as "Rye bread", the PC would keep Bread too).
        s = text(s, local, "Rye bread")
        assertEquals(listOf(OpKind.ADD, OpKind.TEXT), s.ops.map { it.kind })
        assertEquals("Bread", s.ops[0].text)
        assertEquals("Rye bread", items(s).last().text)
        // Removed: the add stays and the removal follows it (dropping the add left Bread on the PC for good).
        s = remove(s, local)
        assertEquals(listOf(OpKind.ADD, OpKind.REMOVE), s.ops.map { it.kind })
        assertTrue(items(s).none { it.text.contains("Bread") })
        // The retry finds the item the first try made; the removal is re-pointed at it and sent.
        val withBread = shop.copy(items = shop.items + UserListItem("li_bread", "Bread", false, 2000))
        s = ListSync.applied(s, (ListSync.next(s) as ListSync.Step.Send).op, withBread)
        val rm = ListSync.next(s) as ListSync.Step.Send
        assertEquals(Methods.LISTS_REMOVE, rm.method)
        assertEquals("li_bread", rm.params["itemId"]!!.jsonPrimitive.content)
        // A queue saved before `sent` existed still loads (it defaults to false).
        val old = """{"server":[],"ops":[{"id":"o1","kind":"done","listId":"ls_shop","itemId":"li_milk","done":true,"at":5}]}"""
        assertFalse(WireJson.decodeFromString(ListsState.serializer(), old).ops.single().sent)
        // And one saved now still loads after a downgrade: keys an app doesn't know are skipped, the queue is kept.
        val sentRm = ListSync.sending(s, rm.op.id)
        val now = WireJson.encodeToString(ListsState.serializer(), sentRm)
        assertTrue(now.contains("\"sent\":true"))
        assertEquals(sentRm, WireJson.decodeFromString(ListsState.serializer(), now.replace("\"sent\":true", "\"sent\":true,\"later\":[1]")))
    }

    @Test fun removeSupersedesEarlierChangesToThatItem() {
        var s = done(base, "li_milk", true)
        s = text(s, "li_milk", "Oat milk")
        s = remove(s, "li_milk")
        assertEquals(listOf(OpKind.REMOVE), s.ops.map { it.kind })
        assertEquals(listOf("Eggs"), items(s).map { it.text })
    }

    @Test fun anOpBeingSentIsNeverCoalescedAway() {
        val s1 = done(base, "li_milk", true)
        val flying = s1.ops[0].id
        // The user unticks while the tick is on its way: the untick must still be sent.
        val s2 = done(s1, "li_milk", false, inFlight = flying)
        assertEquals(listOf(true, false), s2.ops.map { it.done })
        // Removing it while the tick flies keeps the tick (its answer is coming) and queues the removal.
        val s3 = ListSync.enqueue(s1, ListOp(id(), OpKind.REMOVE, "ls_shop", itemId = "li_milk", at = 2000), flying)
        assertEquals(listOf(OpKind.DONE, OpKind.REMOVE), s3.ops.map { it.kind })
    }

    @Test fun clearDoneQueuesARemovalPerTickedItem() {
        var s = done(base, "li_milk", true)
        s = ListSync.clearDone(s, "ls_shop", 2000, ::id)
        assertEquals(listOf(OpKind.REMOVE, OpKind.REMOVE), s.ops.map { it.kind })
        assertEquals(setOf("li_milk", "li_eggs"), s.ops.map { it.itemId }.toSet())
        assertTrue(items(s).isEmpty())
    }

    @Test fun newListsAreDeDuplicatedByName() {
        assertEquals(base, ListSync.enqueue(base, ListOp(id(), OpKind.CREATE, ListSync.LOCAL + "x", name = "shopping", at = 1)))
        val s = ListSync.enqueue(base, ListOp(id(), OpKind.CREATE, ListSync.LOCAL + "x", name = "  Packing ", at = 1))
        assertEquals("Packing", ListSync.view(s).first().name)
    }

    // ── sending ──

    @Test fun stepsCarryWhenTheChangeWasMade() {
        val s = done(base, "li_milk", true, at = 4242)
        val step = ListSync.next(s) as ListSync.Step.Send
        assertEquals(Methods.LISTS_UPDATE, step.method)
        assertEquals("4242", step.params["at"]!!.jsonPrimitive.content)
        assertEquals("true", step.params["done"]!!.jsonPrimitive.content)
        val rm = ListSync.next(remove(base, "li_milk", at = 7)) as ListSync.Step.Send
        assertEquals(Methods.LISTS_REMOVE, rm.method)
        assertEquals("7", rm.params["at"]!!.jsonPrimitive.content)
    }

    @Test fun deletedOnThePcStaysDeleted() {
        // Queued offline: a tick of milk and an add to Shopping.
        var s = done(base, "li_milk", true)
        s = add(s, "Bread")
        // Meanwhile the PC removed milk…
        s = ListSync.onServer(s, listOf(shop.copy(items = shop.items.drop(1))), 5)
        assertEquals("item gone: the tick is dropped, not re-created", ListSync.Step.Drop::class, ListSync.next(s)!!::class)
        s = ListSync.dropped(s, s.ops[0])
        // …then deleted the whole list: the add is dropped too.
        s = ListSync.onServer(s, emptyList(), 6)
        val step = ListSync.next(s)
        assertTrue(step is ListSync.Step.Drop)
        s = ListSync.dropped(s, step!!.op)
        assertTrue(s.ops.isEmpty())
        assertTrue(ListSync.view(s).isEmpty())
    }

    @Test fun anAddIsRePointedToThePcsIdAndLaterChangesFollowIt() {
        var s = add(base, "Bread")
        val local = s.ops[0].itemId!!
        s = done(s, local, true)
        val send = ListSync.next(s) as ListSync.Step.Send
        assertEquals(Methods.LISTS_ADD, send.method)
        assertEquals(send.op.at.toString(), send.params["at"]!!.jsonPrimitive.content)
        assertEquals("ls_shop", send.params["list"]!!.jsonPrimitive.content)
        val after = shop.copy(items = shop.items + UserListItem("li_bread", "Bread", false, 2000, updatedAt = 2000))
        s = ListSync.applied(s, send.op, after)
        assertEquals(after, s.server[0])
        assertEquals("li_bread", s.ops.single().itemId)
        val tick = ListSync.next(s) as ListSync.Step.Send
        assertEquals("li_bread", tick.params["itemId"]!!.jsonPrimitive.content)
    }

    @Test fun aRetriedAddFindsTheItemTheFirstTryMade() {
        // The first lists.add reached the PC but its answer was lost; the PC's copy (an event) already has it.
        var s = add(base, "Bread")
        val local = s.ops[0].itemId!!
        s = done(s, local, true)
        val withBread = shop.copy(items = shop.items + UserListItem("li_bread", "Bread", false, 2000))
        s = ListSync.onServer(s, listOf(withBread), 3000)
        assertEquals("shown once, not twice", 1, items(s).count { it.text == "Bread" })
        // The retry: core skips the open duplicate and answers the same list; the add maps onto li_bread.
        val send = ListSync.next(s) as ListSync.Step.Send
        s = ListSync.applied(s, send.op, withBread)
        assertEquals("li_bread", s.ops.single().itemId)
    }

    @Test fun aListMadeOnThePhoneSyncsThenItsItems() {
        val lid = ListSync.LOCAL + "pack"
        var s = ListSync.enqueue(base, ListOp(id(), OpKind.CREATE, lid, name = "Packing", at = 1))
        s = add(s, "Passport", list = lid)
        assertEquals(listOf("Passport"), items(s, lid).map { it.text })
        val create = ListSync.next(s) as ListSync.Step.Send
        assertEquals("Packing", create.params["list"]!!.jsonPrimitive.content)
        s = ListSync.applied(s, create.op, UserList("ls_pack", "Packing", 5, 5))
        val addStep = ListSync.next(s) as ListSync.Step.Send
        assertEquals("ls_pack", addStep.params["list"]!!.jsonPrimitive.content)
    }

    @Test fun aRemovalThePcKeptLeavesTheItem() {
        var s = remove(base, "li_milk", at = 1)
        val step = ListSync.next(s) as ListSync.Step.Send
        s = ListSync.applied(s, step.op, null, removed = false)
        assertTrue(s.ops.isEmpty())
        assertEquals(listOf("Milk", "Eggs"), items(s).map { it.text })
        s = remove(s, "li_milk", at = 2)
        s = ListSync.applied(s, s.ops[0], null, removed = true)
        assertEquals(listOf("Eggs"), items(s).map { it.text })
    }

    @Test fun addedItemPicksTheNewOneThenAnOpenMatch() {
        val before = shop
        val after = shop.copy(items = shop.items + UserListItem("li_new", "bread", false, 9))
        assertEquals("li_new", ListSync.addedItem(before, after, "Bread"))
        // Core reopened a ticked "Eggs" instead of adding: that one.
        assertEquals("li_eggs", ListSync.addedItem(before, shop, "eggs"))
        // Core cleaned the text differently: the single new item.
        val odd = shop.copy(items = shop.items + UserListItem("li_x", "Bread…", false, 9))
        assertEquals("li_x", ListSync.addedItem(before, odd, "Bread"))
        assertNull(ListSync.addedItem(before, shop, "Cheese"))
    }

    @Test fun stateSurvivesARoundTripThroughStorage() {
        var s = add(base, "Bread")
        s = done(s, "li_milk", true)
        val json = WireJson.encodeToString(ListsState.serializer(), s)
        assertEquals(s, WireJson.decodeFromString(ListsState.serializer(), json))
    }

    @Test fun cleanMatchesCore() {
        assertEquals("Milk (2 pints)", ListSync.clean("  - Milk   (2 pints).  "))
        assertEquals("a b", ListSync.clean("a\nb;"))
    }
}
