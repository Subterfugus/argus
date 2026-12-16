package dev.jarvis.app.assistant

import dev.jarvis.app.net.AttachmentUpload
import dev.jarvis.app.net.WireJson
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

/** A message the user chose to send when the PC is back ("Send when PC is back"). */
@Serializable
data class HeldMessage(
    /** Also its chat.send request id, so a resend after a lost acknowledgement never runs it twice. */
    val id: String,
    /** The phone-side bubble it shows under (a local message id). */
    val localMessageId: String,
    /** The phone thread that bubble is in: a PC chat id, or [ChatStore.LOCAL_ID]. */
    val threadId: String,
    /** The PC chat it goes to; null starts a new chat. */
    val conversationId: String? = null,
    val text: String,
    val source: String,
    val createdAt: Long,
    /** Shared files, kept beside the outbox until sent. */
    val fileNames: List<String> = emptyList(),
    val state: String = HeldState.HELD,
    /** When it expired or was refused. */
    val endedAt: Long? = null,
    /** Why the PC refused it. */
    val reason: String? = null,
    /** Held from the Assist sheet over the lock screen: the PC answers it as a locked phone's ask (chat.send `locked`). */
    val locked: Boolean = false,
)

object HeldState {
    const val HELD = "held"
    const val EXPIRED = "expired"
    const val FAILED = "failed"
    /**
     * The PC already had it from an earlier try that lost its answer, but holds no reply to it (Argus stopped partway
     * through). It counts as delivered: never sent again, only its note is kept.
     */
    const val UNANSWERED = "unanswered"
}

@Serializable
data class OutboxState(val items: List<HeldMessage> = emptyList())

/** What happened to one send. */
sealed interface SendOutcome {
    data class Accepted(val conversationId: String, val assistantMessageId: String?) : SendOutcome
    /** Never reached the PC, or the answer was lost: keep it and resend the same request id later. */
    data object Unreachable : SendOutcome
    /** The PC said no (e.g. the chat was deleted). */
    data class Refused(val reason: String) : SendOutcome
    /** The PC already has it (an earlier try got through) but no reply to it: delivered, not to be sent again. */
    data object Unanswered : SendOutcome
}

/** The outbox's rules. Pure. */
object OutboxRules {
    /** Held this long without the PC coming back, it isn't sent (a day-old request is rarely still wanted). */
    const val HOLD_MS = 24 * 60 * 60_000L
    /** An expired or refused one stays visible (with its note) this long, then goes. */
    const val KEEP_ENDED_MS = 24 * 60 * 60_000L

    /** Adds [m] unless it (or its bubble) is already held. */
    fun hold(s: OutboxState, m: HeldMessage): OutboxState =
        if (s.items.any { it.id == m.id || it.localMessageId == m.localMessageId }) s else s.copy(items = s.items + m)

    fun remove(s: OutboxState, id: String): OutboxState = s.copy(items = s.items.filterNot { it.id == id })

    /** Still waiting to go, oldest first (the order they were asked in). */
    fun due(s: OutboxState, now: Long): List<HeldMessage> =
        s.items.filter { it.state == HeldState.HELD && now - it.createdAt < HOLD_MS }.sortedBy { it.createdAt }

    /** Marks ones held a day as expired (kept for their note) and drops notes that have been shown long enough. */
    fun expire(s: OutboxState, now: Long): OutboxState = s.copy(
        items = s.items.mapNotNull { m ->
            when {
                m.state == HeldState.HELD && now - m.createdAt >= HOLD_MS -> m.copy(state = HeldState.EXPIRED, endedAt = now)
                m.state != HeldState.HELD && now - (m.endedAt ?: m.createdAt) >= KEEP_ENDED_MS -> null
                else -> m
            }
        },
    )

    fun refused(s: OutboxState, id: String, reason: String, now: Long): OutboxState =
        s.copy(items = s.items.map { if (it.id == id) it.copy(state = HeldState.FAILED, endedAt = now, reason = reason) else it })

    fun unanswered(s: OutboxState, id: String, now: Long): OutboxState =
        s.copy(items = s.items.map { if (it.id == id) it.copy(state = HeldState.UNANSWERED, endedAt = now, reason = null) else it })

    /** Not sent (refused or expired): the owner may send it again. Never one the PC has ([HeldState.UNANSWERED]). */
    fun canSendAgain(m: HeldMessage): Boolean = m.state == HeldState.FAILED || m.state == HeldState.EXPIRED

    /**
     * "Send again" on one that wasn't sent: held anew under [newId]. Never the old id: the PC remembers a refused
     * request id for two days and would only repeat the refusal.
     */
    fun sendAgain(s: OutboxState, id: String, newId: String, now: Long): OutboxState = s.copy(
        items = s.items.map {
            if (it.id == id && canSendAgain(it)) it.copy(id = newId, state = HeldState.HELD, createdAt = now, endedAt = null, reason = null) else it
        },
    )

    /**
     * The PC's answer to a resent request id that it took before but never answered (core's RESENT_UNFINISHED). A 1.19.0
     * PC never says it. Matched on words that don't change with the rest of the sentence.
     */
    fun isResentUnfinished(error: String?): Boolean = error?.contains("already has this message", ignoreCase = true) == true

    /** What the phone says when the PC had a message but no reply to it. */
    const val UNANSWERED_NOTE = "Your PC has that message, but Argus may not have answered it. Check the chat."

    /** When [expire] next has something to do; null when nothing is held. */
    fun nextChange(s: OutboxState): Long? = s.items.minOfOrNull {
        if (it.state == HeldState.HELD) it.createdAt + HOLD_MS else (it.endedAt ?: it.createdAt) + KEEP_ENDED_MS
    }

    /** The line under a held bubble. */
    fun caption(m: HeldMessage, pcName: String?): String {
        val pc = pcName?.takeIf { it.isNotBlank() } ?: "your PC"
        return when (m.state) {
            HeldState.HELD -> "Sends when $pc is back"
            HeldState.EXPIRED -> "Not sent: $pc wasn't back within a day"
            HeldState.UNANSWERED -> "Sent, but Argus may not have answered it. Look for it in your chats."
            else -> "Not sent" + (m.reason?.takeIf { it.isNotBlank() }?.let { ": $it" } ?: "")
        }
    }
}

/**
 * The persisted outbox: [dir]/outbox.json, plus each held share's files in [dir]/outbox/<id>.json. Survives
 * restarts; nothing in it is sent unless the user chose "Send when PC is back".
 */
class Outbox(private val dir: File, private val clock: () -> Long = System::currentTimeMillis) {
    private val file = File(dir, "outbox.json")
    private val payloads = File(dir, "outbox")
    private val _state = MutableStateFlow(load())
    val state: StateFlow<OutboxState> = _state.asStateFlow()
    private val sending = Mutex()

    private fun load(): OutboxState =
        runCatching { WireJson.decodeFromString(OutboxState.serializer(), file.readText()) }.getOrDefault(OutboxState())

    @Synchronized
    fun update(block: (OutboxState) -> OutboxState): OutboxState {
        val before = _state.value
        val next = block(before)
        if (next == before) return next
        dir.mkdirs()
        val tmp = File(dir, "outbox.json.tmp")
        tmp.writeText(WireJson.encodeToString(OutboxState.serializer(), next))
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        _state.value = next
        // Files of messages that left the outbox (sent, cancelled, gone from view) aren't needed any more. One that
        // wasn't sent keeps them while its note shows, for "Send again".
        val live = next.items.filter { it.state == HeldState.HELD || OutboxRules.canSendAgain(it) }.mapTo(HashSet()) { "${it.id}.json" }
        payloads.listFiles()?.forEach { if (it.name !in live) it.delete() }
        return next
    }

    /** Holds [m] (and its files) until the PC is back. */
    fun hold(m: HeldMessage, files: List<AttachmentUpload> = emptyList()) {
        if (files.isNotEmpty()) {
            payloads.mkdirs()
            File(payloads, "${m.id}.json").writeText(WireJson.encodeToString(ListSerializer(AttachmentUpload.serializer()), files))
        }
        update { OutboxRules.hold(it, m) }
    }

    fun cancel(id: String) {
        update { OutboxRules.remove(it, id) }
    }

    fun expire() {
        update { OutboxRules.expire(it, clock()) }
    }

    /** "Send again" on one that wasn't sent: held anew under [newId] (its files go with it). False if it can't be. */
    fun sendAgain(id: String, newId: String): Boolean {
        val m = _state.value.items.firstOrNull { it.id == id }?.takeIf { OutboxRules.canSendAgain(it) } ?: return false
        if (m.fileNames.isNotEmpty()) {
            val from = File(payloads, "$id.json")
            if (!from.exists()) return false
            from.renameTo(File(payloads, "$newId.json"))
        }
        update { OutboxRules.sendAgain(it, id, newId, clock()) }
        return true
    }

    fun files(id: String): List<AttachmentUpload> = runCatching {
        WireJson.decodeFromString(ListSerializer(AttachmentUpload.serializer()), File(payloads, "$id.json").readText())
    }.getOrDefault(emptyList())

    /**
     * Sends what's held, oldest first, one at a time, until one can't reach the PC (the rest wait, so they still
     * arrive in order). Returns how many went. Calls at the same time don't send anything twice.
     */
    suspend fun flush(
        send: suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome,
        onUnanswered: (HeldMessage) -> Unit = {},
        onSent: (HeldMessage, SendOutcome.Accepted) -> Unit = { _, _ -> },
    ): Int =
        sending.withLock {
            expire()
            var sent = 0
            while (true) {
                // Re-read each time: one may have been cancelled while the previous one was sending.
                val next = OutboxRules.due(_state.value, clock()).firstOrNull() ?: break
                when (val r = send(next, if (next.fileNames.isEmpty()) emptyList() else files(next.id))) {
                    is SendOutcome.Accepted -> {
                        update { OutboxRules.remove(it, next.id) }
                        sent++
                        onSent(next, r)
                    }
                    is SendOutcome.Refused -> update { OutboxRules.refused(it, next.id, r.reason, clock()) }
                    SendOutcome.Unanswered -> {
                        update { OutboxRules.unanswered(it, next.id, clock()) }
                        onUnanswered(next)
                    }
                    SendOutcome.Unreachable -> break
                }
            }
            sent
        }
}
