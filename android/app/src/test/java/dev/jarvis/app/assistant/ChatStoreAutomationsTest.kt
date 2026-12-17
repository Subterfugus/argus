package dev.jarvis.app.assistant

import dev.jarvis.app.data.Pairing
import dev.jarvis.app.net.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import org.junit.Assert.*
import org.junit.Test

/** automations.places: fetched after connecting, pushed after; never mixed into timers, never crossing pairings. */
class ChatStoreAutomationsTest {
    private val a = Pairing("Desk", emptyList(), 1234, "A", "token", 1)
    private val b = a.copy(fp = "B")
    private val sessionA = ConnState.Connected("Desk", "host", "1", owner = a.owner)
    private val sessionB = ConnState.Connected("Desk", "host", "1", owner = b.owner)
    private val home = PlaceTrigger(name = "Home", lat = 1.0, lon = 2.0, every = true, deviceId = "me")

    private fun fence(id: String) = TimerInfo(id = id, kind = "reminder", label = "Arrive home", dueAt = 0, place = home)
    private fun json(vararg ts: TimerInfo): JsonElement = WireJson.encodeToJsonElement(ListSerializer(TimerInfo.serializer()), ts.toList())

    private inner class Client(var places: suspend () -> JsonElement? = { json(fence("au_1")) }) : PcConnection {
        override val pairing = MutableStateFlow<Pairing?>(a)
        override val state = MutableStateFlow<ConnState>(sessionA)
        override val events = MutableSharedFlow<EventMsg>(extraBufferCapacity = 8)
        override val welcome = MutableStateFlow<WelcomeMsg?>(null)
        var timers: JsonElement = buildJsonArray {}
        override suspend fun rpc(method: String, params: JsonObject, timeoutMs: Long, session: ConnState.Connected?): JsonElement? {
            assertSame(connected, session)
            return when (method) {
                Methods.AUTOMATIONS_PLACES -> places()
                Methods.TIMERS_LIST -> timers
                Methods.CONVERSATIONS_LIST -> buildJsonArray {}
                else -> null
            }
        }
    }

    private fun withStore(client: Client, body: suspend CoroutineScope.(ChatStore, MutableList<Pair<List<String>, ConnState.Connected>>) -> Unit) = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val seen = mutableListOf<Pair<List<String>, ConnState.Connected>>()
            val store = ChatStore(client, scope = scope)
            store.onCoreAutomationPlaces = { list, s -> seen += list.map { it.id } to s }
            body(store, seen)
        } finally {
            scope.cancel()
        }
    }

    private suspend fun Client.push(data: JsonElement?, session: ConnState.Connected = sessionA) =
        events.emit(EventMsg(ev = Events.AUTOMATIONS_PLACES, data = data, session = session))

    @Test
    fun `fetched after connecting and pushed after, never as timers`() = withStore(Client()) { store, seen ->
        assertEquals(listOf("au_1"), store.automationPlaces.value.map { it.id })
        store.refreshAutomationPlaces()
        assertEquals(listOf("au_1"), seen.last().first)
        assertSame(sessionA, seen.last().second)
        assertTrue("timers screens never see them", store.timers.value.isEmpty())
    }

    @Test
    fun `an empty push clears, and so does an event with no list`() {
        val client = Client()
        withStore(client) { store, seen ->
            client.push(json(fence("au_1"), fence("au_2")))
            assertEquals(listOf("au_1", "au_2"), store.automationPlaces.value.map { it.id })
            client.push(json())
            assertTrue(store.automationPlaces.value.isEmpty())
            assertEquals(emptyList<String>(), seen.last().first)
            client.push(json(fence("au_3")))
            client.push(JsonNull)
            assertTrue(store.automationPlaces.value.isEmpty())
            assertEquals(emptyList<String>(), seen.last().first)
            // Unreadable: nothing changes, nothing is applied.
            val before = seen.size
            client.push(JsonObject(emptyMap()))
            assertEquals(before, seen.size)
        }
    }

    @Test
    fun `a fetch that was waiting never overwrites a newer push`() {
        val late = CompletableDeferred<JsonElement?>()
        val client = Client()
        withStore(client) { store, seen ->
            client.places = { late.await() }
            val fetch = async(start = CoroutineStart.UNDISPATCHED) { store.refreshAutomationPlaces() }
            client.push(json(fence("au_new")))
            late.complete(json(fence("au_old")))
            fetch.await()
            assertEquals(listOf("au_new"), store.automationPlaces.value.map { it.id })
            assertEquals(listOf("au_new"), seen.last().first)
            // A fetch started after the push applies as usual.
            client.places = { json(fence("au_next")) }
            store.refreshAutomationPlaces()
            assertEquals(listOf("au_next"), store.automationPlaces.value.map { it.id })
        }
    }

    @Test
    fun `an older core has none, and a lost answer changes nothing`() {
        val client = Client(places = { throw RpcException("Unknown method: automations.places") })
        client.timers = json(TimerInfo(id = "tm_1", label = "Bins", place = home.copy(every = false)))
        withStore(client) { store, seen ->
            assertTrue(store.automationPlaces.value.isEmpty())
            store.refreshAutomationPlaces()
            assertEquals("refused counts as none", emptyList<String>(), seen.single().first)
            assertEquals("ordinary reminders still arrive", listOf("tm_1"), store.timers.value.map { it.id })

            client.push(json(fence("au_1")))
            client.places = { throw NotConnectedException() }
            store.refreshAutomationPlaces()
            assertEquals(listOf("au_1"), store.automationPlaces.value.map { it.id })
            client.places = { withTimeout(1) { awaitCancellation() } }
            store.refreshAutomationPlaces()
            assertEquals(listOf("au_1"), store.automationPlaces.value.map { it.id })
        }
    }

    @Test
    fun `an old pairing's late answer and events never reach the new one`() {
        val late = CompletableDeferred<JsonElement?>()
        val client = Client()
        withStore(client) { store, seen ->
            client.places = { late.await() }
            val fetch = async(start = CoroutineStart.UNDISPATCHED) { store.refreshAutomationPlaces() }
            client.places = { json() }
            client.pairing.value = b
            assertTrue("a pairing change forgets them", store.automationPlaces.value.isEmpty())
            client.state.value = sessionB
            assertSame(sessionB, seen.last().second)

            late.complete(json(fence("au_a")))
            fetch.await()
            client.push(json(fence("au_a2")), sessionA)
            assertTrue(store.automationPlaces.value.isEmpty())
            assertTrue(seen.none { it.second === sessionA && it.first.any { id -> id.startsWith("au_a") } })

            client.push(json(fence("au_b")), sessionB)
            assertEquals(listOf("au_b"), store.automationPlaces.value.map { it.id })
            assertSame(sessionB, seen.last().second)
        }
    }
}
