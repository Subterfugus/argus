package dev.jarvis.app.lists

import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The phone's lists, usable with the PC out of reach. Pure logic (no Android), unit-tested on the JVM;
 * [ListsStore] keeps the state, talks to core and feeds the screen.
 *
 * State = the PC's lists as last seen ([ListsState.server]) + the changes made on the phone and not yet on the
 * PC ([ListsState.ops], in order). What the screen shows is [view]: the server copy with the changes on top.
 * Every change goes through the queue, online or not; online it is sent at once.
 *
 * Rules when the queue reaches the PC:
 *  - De-duplicated before sending ([enqueue]): a newer tick/edit of an item replaces the older one; a change
 *    that ends where the PC already is (tick then untick) is dropped; removing an item made on the phone drops
 *    it and everything about it; an item already open on the list isn't added twice. Core also skips an add
 *    whose text is already open, so a retried add never makes two.
 *  - Last write wins per item: adds, ticks, edits and removals carry when they were made (`at`) and the phone's
 *    clock as they're sent (`sentAt`, so core can correct a phone clock that's off); core keeps an item the PC
 *    changed after that (lists.update / lists.remove `at`) and never lets this phone's own earlier change beat its
 *    later one (core/src/sync-order.ts).
 *  - Deleted on the PC stays deleted: a change to an item or list the PC no longer has is dropped, never
 *    re-created (core also refuses lists.add by a deleted list's id).
 *  - Items and lists made on the phone get a local id ("local-…") until the PC answers; later changes to them
 *    are re-pointed at the PC's id.
 */
object ListSync {
    const val LOCAL = "local-"

    fun isLocal(id: String?) = id != null && id.startsWith(LOCAL)

    /** Item text the way core keeps it (cleanItem): one line, no bullet, no trailing full stop. */
    fun clean(text: String): String = text
        .replace(Regex("[\\u0000-\\u001f\\u007f]"), " ")
        .replace(Regex("\\s+"), " ")
        .trim()
        .replace(Regex("^[-*•]\\s*"), "")
        .replace(Regex("[.;]+$"), "")
        .trim()
        .take(200)

    private fun same(a: String, b: String) = clean(a).equals(clean(b), ignoreCase = true)

    // ───────────────────────────── what the screen shows ─────────────────────────────

    /** The server copy with the queued changes applied, in order. */
    fun view(s: ListsState): List<UserList> {
        val lists = s.server.map { l -> l.copy(items = l.items.toMutableList()) }.toMutableList()
        // A local id that turned out to mean something already there (an add of an open item, a new list
        // whose name exists).
        val alias = HashMap<String, String>()
        fun lid(id: String) = alias[id] ?: id
        fun items(l: UserList) = l.items as MutableList<UserListItem>
        for (op in s.ops) {
            when (op.kind) {
                OpKind.CREATE -> {
                    val name = op.name.orEmpty()
                    val existing = lists.firstOrNull { it.name.equals(name, ignoreCase = true) }
                    if (existing != null) alias[op.listId] = existing.id
                    else lists.add(0, UserList(id = op.listId, name = name, createdAt = op.at, updatedAt = op.at, items = mutableListOf()))
                }
                OpKind.ADD -> {
                    val l = lists.firstOrNull { it.id == lid(op.listId) } ?: continue
                    val text = clean(op.text.orEmpty())
                    val its = items(l)
                    val open = its.firstOrNull { !it.done && same(it.text, text) }
                    val done = its.indexOfFirst { it.done && same(it.text, text) }
                    when {
                        open != null -> alias[op.itemId.orEmpty()] = open.id
                        done >= 0 -> {
                            alias[op.itemId.orEmpty()] = its[done].id
                            its[done] = its[done].copy(done = false, doneAt = null)
                        }
                        else -> its.add(UserListItem(id = op.itemId.orEmpty(), text = text, done = false, createdAt = op.at, updatedAt = op.at))
                    }
                }
                OpKind.DONE, OpKind.TEXT, OpKind.REMOVE -> {
                    val l = lists.firstOrNull { it.id == lid(op.listId) } ?: continue
                    val its = items(l)
                    val i = its.indexOfFirst { it.id == lid(op.itemId.orEmpty()) }
                    if (i < 0) continue
                    when (op.kind) {
                        OpKind.DONE -> its[i] = its[i].copy(done = op.done == true, doneAt = if (op.done == true) op.at else null)
                        OpKind.TEXT -> its[i] = its[i].copy(text = clean(op.text.orEmpty()))
                        else -> its.removeAt(i)
                    }
                }
            }
        }
        return lists.map { it.copy(items = it.items.toList()) }
    }

    // ───────────────────────────── queueing a change ─────────────────────────────

    /**
     * Queue [op], de-duplicated against what's already queued. [inFlight] = the op being sent right now: it, and any
     * op sent before whose answer never came ([ListOp.sent]: it may be on the PC already), is never rewritten or
     * dropped, so a change after it is always queued. (An add folded into or dropped after it reached the PC left the
     * PC with the old text as a second item, or with an item the phone had removed.)
     */
    fun enqueue(s: ListsState, op: ListOp, inFlight: String? = null): ListsState {
        val ops = s.ops
        fun keep(o: ListOp) = o.id == inFlight || o.sent
        when (op.kind) {
            OpKind.CREATE -> {
                if (view(s).any { it.name.equals(op.name.orEmpty().trim(), ignoreCase = true) }) return s
                return s.copy(ops = ops + op.copy(name = op.name.orEmpty().trim()))
            }
            OpKind.ADD -> {
                val text = clean(op.text.orEmpty())
                if (text.isEmpty()) return s
                val l = view(s).firstOrNull { it.id == op.listId } ?: return s
                if (l.items.any { !it.done && same(it.text, text) }) return s
                return s.copy(ops = ops + op.copy(text = text))
            }
            OpKind.REMOVE -> {
                val item = op.itemId ?: return s
                val rest = ops.filter { it.itemId != item || keep(it) }
                // Made on the phone and never sent: it simply never existed.
                if (isLocal(item) && rest.none { it.itemId == item }) return s.copy(ops = rest)
                return s.copy(ops = rest + op)
            }
            OpKind.DONE, OpKind.TEXT -> {
                val item = op.itemId ?: return s
                val clean = if (op.kind == OpKind.TEXT) clean(op.text.orEmpty()).also { if (it.isEmpty()) return s } else null
                val busy = ops.any { it.itemId == item && keep(it) }
                if (op.kind == OpKind.TEXT && isLocal(item) && !busy) {
                    // Not on the PC yet: the add carries the new text.
                    val add = ops.indexOfFirst { it.kind == OpKind.ADD && it.itemId == item }
                    if (add >= 0) return s.copy(ops = ops.toMutableList().also { it[add] = it[add].copy(text = clean) })
                }
                val rest = ops.filter { !(it.itemId == item && it.kind == op.kind) || keep(it) }
                if (!busy) {
                    val base = if (isLocal(item)) null else s.server.flatMap { it.items }.firstOrNull { it.id == item }
                    val unchanged = when (op.kind) {
                        OpKind.DONE -> if (isLocal(item)) op.done != true else base != null && base.done == (op.done == true)
                        else -> base != null && base.text == clean
                    }
                    if (unchanged) return s.copy(ops = rest)
                }
                return s.copy(ops = rest + op.copy(text = clean ?: op.text))
            }
        }
        return s
    }

    /** "Clear done" on [listId]: a removal for each ticked item. */
    fun clearDone(s: ListsState, listId: String, at: Long, newId: () -> String, inFlight: String? = null): ListsState {
        val done = view(s).firstOrNull { it.id == listId }?.items?.filter { it.done }.orEmpty()
        return done.fold(s) { acc, it -> enqueue(acc, ListOp(newId(), OpKind.REMOVE, listId, itemId = it.id, at = at), inFlight) }
    }

    // ───────────────────────────── sending ─────────────────────────────

    sealed interface Step {
        val op: ListOp

        data class Send(override val op: ListOp, val method: String, val params: JsonObject) : Step

        /** Nothing to send: the list or item is gone on the PC (it stays gone), or it never reached it. */
        data class Drop(override val op: ListOp, val why: String) : Step
    }

    /**
     * What to do with the first queued change, against the server copy; null = nothing queued. [sentAt] = the phone's
     * clock now: sent beside `at` so the PC can put `at` on its own clock (core 1.19.1; an older one ignores both on
     * lists.add and `sentAt` everywhere). Adds carry `at` too, so this phone's next queued tick or rename of the new
     * item isn't taken for an older change than the add (it was stamped with the time it arrived).
     */
    fun next(s: ListsState, sentAt: Long? = null): Step? {
        val op = s.ops.firstOrNull() ?: return null
        if (op.kind == OpKind.CREATE) {
            return Step.Send(op, Methods.LISTS_ADD, buildJsonObject { put("list", op.name.orEmpty()); put("items", JsonArray(emptyList())) })
        }
        if (isLocal(op.listId)) return Step.Drop(op, "its list never reached the PC")
        val list = s.server.firstOrNull { it.id == op.listId } ?: return Step.Drop(op, "list deleted on the PC")
        fun stamp(b: JsonObjectBuilder) {
            b.put("at", op.at)
            sentAt?.let { b.put("sentAt", it) }
        }
        if (op.kind == OpKind.ADD) {
            return Step.Send(op, Methods.LISTS_ADD, buildJsonObject {
                put("list", list.id)
                put("items", JsonArray(listOf(JsonPrimitive(op.text.orEmpty()))))
                stamp(this)
            })
        }
        val item = op.itemId
        if (item == null || isLocal(item)) return Step.Drop(op, "its item never reached the PC")
        if (list.items.none { it.id == item }) return Step.Drop(op, "item deleted on the PC")
        return when (op.kind) {
            OpKind.DONE -> Step.Send(op, Methods.LISTS_UPDATE, buildJsonObject { put("list", list.id); put("itemId", item); put("done", op.done == true); stamp(this) })
            OpKind.TEXT -> Step.Send(op, Methods.LISTS_UPDATE, buildJsonObject { put("list", list.id); put("itemId", item); put("text", op.text.orEmpty()); stamp(this) })
            else -> Step.Send(op, Methods.LISTS_REMOVE, buildJsonObject { put("list", list.id); put("itemId", item); stamp(this) })
        }
    }

    /**
     * The PC took [op]. [result] = the list it answered with (lists.add / lists.update); for lists.remove,
     * [removed] = it really removed it (false: the PC changed the item later and kept it).
     */
    fun applied(s: ListsState, op: ListOp, result: UserList?, removed: Boolean = true): ListsState {
        var server = s.server
        var ops = s.ops.filterNot { it.id == op.id }
        if (result != null) {
            val before = server.firstOrNull { it.id == result.id }
            server = if (before != null) server.map { if (it.id == result.id) result else it } else listOf(result) + server
            // Re-point later changes from the phone's local id to the PC's.
            when (op.kind) {
                OpKind.CREATE -> ops = ops.map { if (it.listId == op.listId) it.copy(listId = result.id) else it }
                OpKind.ADD -> {
                    val real = addedItem(before, result, op.text.orEmpty())
                    val local = op.itemId
                    if (local != null) {
                        ops = if (real != null) ops.map { if (it.itemId == local) it.copy(itemId = real) else it }
                        else ops.filterNot { it.itemId == local }
                    }
                }
            }
        } else if (op.kind == OpKind.REMOVE && removed) {
            server = server.map { l -> if (l.id == op.listId) l.copy(items = l.items.filterNot { it.id == op.itemId }) else l }
        }
        return s.copy(server = server, ops = ops)
    }

    /** [opId] is about to be sent: from now on it may be on the PC even if no answer comes (see [enqueue]). */
    fun sending(s: ListsState, opId: String): ListsState =
        if (s.ops.none { it.id == opId && !it.sent }) s else s.copy(ops = s.ops.map { if (it.id == opId) it.copy(sent = true) else it })

    /** Drop [op] without sending it. */
    fun dropped(s: ListsState, op: ListOp): ListsState {
        var ops = s.ops.filterNot { it.id == op.id }
        // Whatever was about that local item or list can't be sent either.
        if (op.kind == OpKind.ADD && isLocal(op.itemId)) ops = ops.filterNot { it.itemId == op.itemId }
        if (op.kind == OpKind.CREATE) ops = ops.filterNot { it.listId == op.listId }
        return s.copy(ops = ops)
    }

    /** Which item of [after] an add of [text] became: a new one with that text, else the one already there. */
    fun addedItem(before: UserList?, after: UserList, text: String): String? {
        val had = before?.items?.mapTo(HashSet()) { it.id }.orEmpty()
        val match = after.items.filter { same(it.text, text) }
        match.firstOrNull { it.id !in had }?.let { return it.id }
        match.firstOrNull { !it.done }?.let { return it.id }
        match.firstOrNull()?.let { return it.id }
        val fresh = after.items.filter { it.id !in had }
        return fresh.singleOrNull()?.id
    }

    /** New lists from the PC (lists.list or lists.updated). */
    fun onServer(s: ListsState, lists: List<UserList>, now: Long): ListsState = s.copy(server = lists, loaded = true, syncedAt = now)
}

object OpKind {
    const val CREATE = "create"
    const val ADD = "add"
    const val DONE = "done"
    const val TEXT = "text"
    const val REMOVE = "remove"
}

/** One change made on the phone, waiting for the PC. */
@Serializable
data class ListOp(
    /** Unique per change. */
    val id: String,
    val kind: String,
    /** The PC's list id, or a local one for a list made on the phone. */
    val listId: String,
    /** add: the new item's local id; done/text/remove: the item. */
    val itemId: String? = null,
    val text: String? = null,
    val done: Boolean? = null,
    /** create: the new list's name. */
    val name: String? = null,
    /** When the change was made (epoch ms, phone clock): last write wins against the PC's changes. */
    val at: Long,
    /** Sent at least once (its answer may have been lost): never rewritten or dropped by a later change. */
    val sent: Boolean = false,
)

@Serializable
data class ListsState(
    val server: List<UserList> = emptyList(),
    val ops: List<ListOp> = emptyList(),
    /** The PC's lists have been seen at least once. */
    val loaded: Boolean = false,
    /** When they were last seen. */
    val syncedAt: Long = 0,
)
