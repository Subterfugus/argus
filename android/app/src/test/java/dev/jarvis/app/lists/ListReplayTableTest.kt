package dev.jarvis.app.lists

import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The phone's offline list queue against src/test/resources/list-replay.json (1.19 review, finding 3). This side checks
 * what the queue sends, in what order and with which `at`, and what the phone shows afterwards; core/test/lists.test.ts
 * replays the same `sent` through the PC's real handlers and checks the PC ends at `final`. A change to the queue's rules
 * that changes what is sent fails here until the table (and so the PC's check of it) says so.
 */
class ListReplayTableTest {
    private val table: JsonObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("list-replay.json") ?: error("list-replay.json is missing")
        Json.parseToJsonElement(stream.bufferedReader(Charsets.UTF_8).readText()).jsonObject
    }

    private val STEP = 1000L
    private val SENT_AT = 99_000L

    private fun str(e: JsonElement) = e.jsonPrimitive.content

    @Test fun theQueueSendsWhatTheTableSays() {
        val cases = table["cases"]!!.jsonArray.map { it.jsonObject }
        assertTrue(cases.size >= 8)
        for (c in cases) runCase(c)
    }

    private fun runCase(c: JsonObject) {
        val name = str(c["name"]!!)
        var ids = 0
        // id → how the table names it (a start item's text, or the text its add reached the PC with); lists by name.
        val symbol = HashMap<String, String>()
        val server = c["start"]!!.jsonObject.entries.map { (list, items) ->
            val lid = "ls_${list.lowercase()}"
            symbol[lid] = list
            UserList(lid, list, 0, 0, items.jsonArray.map { row ->
                val r = row.jsonArray
                val iid = "li_${++ids}"
                symbol[iid] = str(r[0])
                UserListItem(iid, str(r[0]), r[1].jsonPrimitive.boolean, 0, updatedAt = 0)
            })
        }
        var s = ListsState(server = server, loaded = true)
        var opN = 0
        fun listIn(name: String) = ListSync.view(s).first { it.name == name }
        fun itemIn(list: String, text: String) = listIn(list).items.first { it.text == text }

        // The phone, offline: one change per step.
        c["phone"]!!.jsonArray.forEachIndexed { i, a ->
            val act = a.jsonArray.map { (it as JsonPrimitive).content }
            val at = (i + 1) * STEP
            val op = when (act[0]) {
                "create" -> ListOp("op${++opN}", OpKind.CREATE, ListSync.LOCAL + "list${opN}", name = act[1], at = at)
                "add" -> ListOp("op${++opN}", OpKind.ADD, listIn(act[1]).id, itemId = ListSync.LOCAL + "item${opN}", text = act[2], at = at)
                "done" -> ListOp("op${++opN}", OpKind.DONE, listIn(act[1]).id, itemId = itemIn(act[1], act[2]).id, done = act[3].toBoolean(), at = at)
                "text" -> ListOp("op${++opN}", OpKind.TEXT, listIn(act[1]).id, itemId = itemIn(act[1], act[2]).id, text = act[3], at = at)
                "remove" -> ListOp("op${++opN}", OpKind.REMOVE, listIn(act[1]).id, itemId = itemIn(act[1], act[2]).id, at = at)
                else -> error("$name: unknown phone action ${act[0]}")
            }
            s = ListSync.enqueue(s, op)
        }

        // Back online: a fake PC that just does what it's told (the real rules are the core test's job).
        val sent = ArrayList<String>()
        var guard = 0
        while (guard++ < 50) {
            val step = ListSync.next(s, SENT_AT) ?: break
            if (step is ListSync.Step.Drop) {
                s = ListSync.dropped(s, step.op)
                continue
            }
            step as ListSync.Step.Send
            val p = step.params
            val at = p["at"]?.jsonPrimitive?.longOrNull
            if (step.op.kind != OpKind.CREATE) {
                assertEquals("$name: at", step.op.at, at)
                assertEquals("$name: sentAt", SENT_AT, p["sentAt"]?.jsonPrimitive?.long)
            }
            val opAt = step.op.at / STEP
            when (step.method) {
                Methods.LISTS_ADD -> {
                    val items = p["items"]!!.jsonArray
                    val ref = str(p["list"]!!)
                    if (items.isEmpty()) {
                        val lid = "ls_${ref.lowercase()}"
                        symbol[lid] = ref
                        val l = UserList(lid, ref, 0, 0, emptyList())
                        sent += line(JsonArray(listOf(JsonPrimitive("create"), JsonPrimitive(ref))), opAt)
                        s = ListSync.applied(s, step.op, l)
                    } else {
                        val text = str(items[0])
                        val l = s.server.first { it.id == ref }
                        val same = l.items.indexOfFirst { it.text.equals(text, ignoreCase = true) }
                        val after = if (same >= 0) l.copy(items = l.items.toMutableList().also { it[same] = it[same].copy(done = false) })
                        else {
                            val iid = "li_${++ids}"
                            symbol[iid] = text
                            l.copy(items = l.items + UserListItem(iid, text, false, 0, updatedAt = 0))
                        }
                        sent += line(JsonArray(listOf(JsonPrimitive("add"), JsonPrimitive(symbol[ref]), JsonPrimitive(text))), opAt)
                        s = ListSync.applied(s, step.op, after)
                    }
                }
                Methods.LISTS_UPDATE -> {
                    val ref = str(p["list"]!!)
                    val iid = str(p["itemId"]!!)
                    val l = s.server.first { it.id == ref }
                    val done = p["done"]?.jsonPrimitive?.booleanOrNull
                    val text = p["text"]?.jsonPrimitive?.content
                    val after = l.copy(items = l.items.map { if (it.id != iid) it else it.copy(done = done ?: it.done, text = text ?: it.text) })
                    val op = if (done != null) listOf(JsonPrimitive("done"), JsonPrimitive(symbol[ref]), JsonPrimitive(symbol[iid]), JsonPrimitive(done))
                    else listOf(JsonPrimitive("text"), JsonPrimitive(symbol[ref]), JsonPrimitive(symbol[iid]), JsonPrimitive(text))
                    sent += line(JsonArray(op), opAt)
                    s = ListSync.applied(s, step.op, after)
                }
                Methods.LISTS_REMOVE -> {
                    val ref = str(p["list"]!!)
                    val iid = str(p["itemId"]!!)
                    sent += line(JsonArray(listOf(JsonPrimitive("remove"), JsonPrimitive(symbol[ref]), JsonPrimitive(symbol[iid]))), opAt)
                    s = ListSync.applied(s, step.op, null)
                }
                else -> error("$name: unexpected ${step.method}")
            }
        }
        assertTrue("$name: queue drained", s.ops.isEmpty())
        val want = c["sent"]!!.jsonArray.map { line(it.jsonObject["op"]!!.jsonArray, it.jsonObject["at"]!!.jsonPrimitive.long) }
        assertEquals(name, want, sent)

        // With nothing changed on the PC meanwhile, the phone ends showing what the PC ends with.
        if (c["pc"] == null) {
            val view = ListSync.view(s)
            for ((list, rows) in c["final"]!!.jsonObject) {
                val got = view.first { it.name == list }.items.map { listOf(it.text, it.done.toString()) }
                val exp = rows.jsonArray.map { r -> r.jsonArray.map { (it as JsonPrimitive).content } }
                assertEquals("$name: $list", exp, got)
            }
        }
    }

    private fun line(op: JsonArray, at: Long) = "${op.joinToString("|") { (it as JsonPrimitive).content }} @$at"
}
