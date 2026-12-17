package dev.jarvis.app.assistant

import dev.jarvis.app.data.Pairing
import dev.jarvis.app.net.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import org.junit.Assert.*
import org.junit.Test

class ChatStorePairingTest {
    private val a = Pairing("Desk", emptyList(), 1234, "A", "token", 1)
    private val b = a.copy(fp = "B")
    private val summary = ConversationSummary("private-chat", "A only", 1000)
    private val sessionA = ConnState.Connected("Desk", "host", "1", owner = a.owner)
    private val sessionB = ConnState.Connected("Desk", "host", "1", owner = b.owner)
    private val summaryJson = WireJson.encodeToJsonElement(ConversationSummary.serializer(), summary)
    private val detailJson = WireJson.encodeToJsonElement(ConversationDetail.serializer(), ConversationDetail(summary))

    private inner class Client : PcConnection {
        override val pairing = MutableStateFlow<Pairing?>(a)
        override val state = MutableStateFlow<ConnState>(sessionA)
        override val events = MutableSharedFlow<EventMsg>(extraBufferCapacity = 8)
        override val welcome = MutableStateFlow<WelcomeMsg?>(null)
        var firstPage = buildJsonArray { add(summaryJson) }
        var late: CompletableDeferred<JsonElement>? = null
        override suspend fun rpc(method: String, params: JsonObject, timeoutMs: Long, session: ConnState.Connected?): JsonElement? {
            assertSame(connected, session)
            return when (method) {
                Methods.CONVERSATIONS_LIST -> firstPage
                Methods.CONVERSATIONS_GET -> late?.await() ?: detailJson
                else -> null
            }
        }
    }

    @Test
    fun `forget clears live state after successful refresh and late replies and events cannot restore it`() = runBlocking {
        val client = Client()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val store = ChatStore(client, scope = scope)
            assertTrue(store.conversationsLoaded.value)
            assertEquals(listOf(summary), store.conversations.value)
            store.setCurrent(summary.id)
            assertFalse(store.needsLoad(summary.id))
            val late = CompletableDeferred<JsonElement>()
            client.late = late
            val request = async(start = CoroutineStart.UNDISPATCHED) { store.fetchThread(summary.id) }
            client.pairing.value = null
            assertNull(store.currentId.value)
            assertTrue(store.conversations.value.isEmpty())
            assertTrue(store.threads.value.isEmpty())
            assertTrue(store.needsLoad(summary.id))
            assertFalse(store.conversationsLoaded.value)
            client.firstPage = buildJsonArray {}
            client.pairing.value = b
            client.state.value = sessionB
            late.complete(detailJson)
            assertNull(request.await())
            client.events.emit(EventMsg(ev = Events.CONVERSATION_UPDATED, data = summaryJson, session = sessionA))
            assertTrue(store.conversationsLoaded.value)
            assertTrue(store.conversations.value.isEmpty())
            assertTrue(store.threads.value.isEmpty())
            assertFalse(store.moreConversations.value)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `same PC reconnect after last chat deleted clears open history and rejects old socket responses`() = runBlocking {
        val client = Client()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val store = ChatStore(client, scope = scope)
            store.setCurrent(summary.id)
            val late = CompletableDeferred<JsonElement>()
            client.late = late
            val request = async(start = CoroutineStart.UNDISPATCHED) { store.loadThread(summary.id) }
            client.state.value = ConnState.Idle("Desk")
            assertEquals(listOf(summary), store.conversations.value)
            client.firstPage = buildJsonArray {}
            client.state.value = ConnState.Connected("Desk", "host", "1", owner = a.owner)
            late.complete(detailJson)
            assertFalse(request.await())
            assertNull(store.currentId.value)
            assertTrue(store.conversations.value.isEmpty())
            assertTrue(store.threads.value.isEmpty())
        } finally {
            scope.cancel()
        }
    }
}
