package dev.jarvis.app.assistant

import dev.jarvis.app.net.AttachmentUpload
import dev.jarvis.app.net.WireJson
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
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
    /** Missing on pre-upgrade entries. Never infer a destination from a later connection. */
    val owner: String? = null,
    /** The payload survives a new request id on Send again. */
    val payloadId: String? = null,
    val payloadHash: String? = null,
) {
    fun belongsTo(current: String?) = !owner.isNullOrBlank() && owner == current
    val fileId: String get() = payloadId ?: id
}

object HeldState {
    const val HELD = "held"
    const val EXPIRED = "expired"
    const val FAILED = "failed"
    const val MISSING_FILES = "missing-files"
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
                m.state == HeldState.MISSING_FILES || m.owner.isNullOrBlank() -> m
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
            if (it.id == id && canSendAgain(it)) it.copy(id = newId, payloadId = it.fileId, state = HeldState.HELD, createdAt = now, endedAt = null, reason = null) else it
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
    fun nextChange(s: OutboxState): Long? = s.items.filterNot {
        it.state == HeldState.MISSING_FILES || it.owner.isNullOrBlank()
    }.minOfOrNull {
        if (it.state == HeldState.HELD) it.createdAt + HOLD_MS else (it.endedAt ?: it.createdAt) + KEEP_ENDED_MS
    }

    /** The line under a held bubble. */
    fun caption(m: HeldMessage, pcName: String?): String {
        val pc = pcName?.takeIf { it.isNotBlank() } ?: "your PC"
        return when (m.state) {
            HeldState.MISSING_FILES -> "Not sent. Reattach the original files to send this message."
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
class Outbox(
    private val dir: File,
    private val owner: () -> String?,
    private val clock: () -> Long = System::currentTimeMillis,
) {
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
        val live = next.items.filter { it.state != HeldState.UNANSWERED }.mapTo(HashSet()) { "${it.fileId}.json" }
        payloads.listFiles()?.forEach { if (it.name !in live) it.delete() }
        return next
    }

    /** Holds [m] (and its files) until the PC is back. */
    @Synchronized
    fun hold(m: HeldMessage, files: List<AttachmentUpload> = emptyList()) {
        if (_state.value.items.any { it.id == m.id || it.localMessageId == m.localMessageId }) return
        val item = m.copy(owner = m.owner ?: owner(), fileNames = m.fileNames.ifEmpty { files.map { it.name } })
        val stored = if (files.isEmpty()) item else writePayload(item, files)
        update { OutboxRules.hold(it, stored) }
    }

    private fun digest(bytes: ByteArray) =
        java.util.Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(bytes))

    private fun writePayload(item: HeldMessage, files: List<AttachmentUpload>): HeldMessage {
        val bytes = WireJson.encodeToString(ListSerializer(AttachmentUpload.serializer()), files).toByteArray()
        payloads.mkdirs()
        val tmp = File(payloads, "payload.tmp")
        tmp.writeBytes(bytes)
        Files.move(tmp.toPath(), payload(item).toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        return item.copy(payloadHash = digest(bytes))
    }

    private fun payload(item: HeldMessage) = File(payloads, "${item.fileId}.json")

    private fun readPayload(item: HeldMessage): List<AttachmentUpload>? {
        if (item.fileNames.isEmpty()) return if (item.payloadHash == null && !payload(item).exists()) emptyList() else null
        return runCatching {
            val bytes = payload(item).readBytes()
            if (item.payloadHash != null && item.payloadHash != digest(bytes)) return null
            WireJson.decodeFromString(ListSerializer(AttachmentUpload.serializer()), bytes.decodeToString())
                .takeIf { files -> files.map { it.name } == item.fileNames && files.all { it.dataBase64.isNotBlank() } }
        }.getOrNull()
    }

    private fun missing(item: HeldMessage) {
        update { s -> s.copy(items = s.items.map { if (it == item) it.copy(state = HeldState.MISSING_FILES) else it }) }
    }

    /** Picking the original files explicitly resumes this send, with the same id in case a reply was lost. */
    @Synchronized
    fun reattach(id: String, files: List<AttachmentUpload>): Boolean {
        val m = _state.value.items.firstOrNull { it.id == id } ?: return false
        if (m.state != HeldState.MISSING_FILES || !m.belongsTo(owner())) return false
        if (files.isEmpty() || files.map { it.name } != m.fileNames || files.any { it.dataBase64.isBlank() }) return false
        val fixed = writePayload(m, files).copy(state = HeldState.HELD, createdAt = clock(), endedAt = null, reason = null)
        update { s -> s.copy(items = s.items.map { if (it == m) fixed else it }) }
        return true
    }

    fun cancel(id: String) {
        update { OutboxRules.remove(it, id) }
    }

    fun expire() {
        update { OutboxRules.expire(it, clock()) }
    }

    /** "Send again" on one that wasn't sent: held anew under [newId] (its files go with it). False if it can't be. */
    @Synchronized
    fun sendAgain(id: String, newId: String): Boolean {
        val m = _state.value.items.firstOrNull { it.id == id }?.takeIf { OutboxRules.canSendAgain(it) && it.belongsTo(owner()) } ?: return false
        val intact = readPayload(m) != null
        // Only the manifest changes. Both sides of its atomic replacement reference the same file.
        // Reserve the new id even if a reattachment is needed. The PC remembers a refused id.
        update {
            val retry = OutboxRules.sendAgain(it, id, newId, clock())
            if (intact) retry else retry.copy(items = retry.items.map { item ->
                if (item.id == newId) item.copy(state = HeldState.MISSING_FILES) else item
            })
        }
        return intact
    }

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
            val destination = owner() ?: return@withLock 0
            var sent = 0
            while (destination == owner()) {
                // Re-read each time: one may have been cancelled while the previous one was sending.
                val next = OutboxRules.due(_state.value, clock()).firstOrNull { it.belongsTo(destination) } ?: break
                val files = readPayload(next)
                if (files == null) {
                    missing(next)
                    continue
                }
                if (!next.belongsTo(owner()) || next !in _state.value.items) continue
                when (val r = send(next, files)) {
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
