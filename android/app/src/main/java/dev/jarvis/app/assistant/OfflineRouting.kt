package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConnState

/** Where a typed or spoken request goes, and where the phone's own answers are kept. Pure, for tests. */
object OfflineRouting {
    enum class Route { ONLINE, WAIT, OFFLINE }

    /** How long a request waits for a connection that's on its way before the phone answers it itself. */
    const val WAIT_MS = 8_000L

    /** Ids of messages answered on the phone (never on the PC) start with this. */
    const val LOCAL_PREFIX = "phone-"

    /**
     * Connected: send it. Reaching the PC (or about to, after the app came back): wait for it. Offline, revoked
     * or unpaired: answer on the phone now (an Offline PC is retried in the background; waiting on every
     * question for a PC that's switched off would make the phone feel broken).
     */
    fun route(state: ConnState): Route = when (state) {
        is ConnState.Connected -> Route.ONLINE
        is ConnState.Connecting, is ConnState.Idle -> Route.WAIT
        is ConnState.Offline, is ConnState.Rejected, ConnState.Unpaired -> Route.OFFLINE
    }

    /** True once waiting can stop: connected, or it's clear the PC won't answer soon. */
    fun settled(state: ConnState): Boolean = route(state) != Route.WAIT

    /** The chat an offline answer belongs in: the one it was asked in, else the phone's own thread. */
    fun target(currentId: String?): String = currentId ?: ChatStore.LOCAL_ID

    fun isLocal(m: ChatMessage): Boolean = m.id.startsWith(LOCAL_PREFIX)

    /**
     * A chat reloaded from the PC keeps the exchanges the phone answered in it while the PC was out of reach
     * (the PC never saw them), in time order.
     */
    fun merge(server: List<ChatMessage>, existing: List<ChatMessage>?, now: Long = System.currentTimeMillis()): List<ChatMessage> {
        if (existing.isNullOrEmpty() || existing === server) return server
        val ids = server.mapTo(HashSet()) { it.id }
        val newest = server.maxOfOrNull { it.createdAt } ?: Long.MIN_VALUE
        // The PC stores a reply only once it's finished, so a reply still streaming isn't in [server]: keep it (newer
        // than everything the PC sent, and recent), or the deltas still to come would start a reply cut off at the front.
        val local = existing.orEmpty().filter {
            it.id !in ids && (isLocal(it) || (it.role == "assistant" && it.createdAt > newest && now - it.createdAt < STREAMING_MAX_MS))
        }
        if (local.isEmpty()) return server
        return (server + local).sortedBy { it.createdAt }
    }

    /** How long an unfinished reply from the PC is kept over a reload (the PC's own limit for a live reply). */
    const val STREAMING_MAX_MS = 30 * 60_000L
}
