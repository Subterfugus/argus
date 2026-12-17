package dev.jarvis.app.assistant

import android.util.Log
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.WireJson
import java.io.File
import kotlinx.serialization.Serializable

/**
 * The conversation list and the last chats opened, saved on the phone so they can be read with the PC out of reach.
 * In noBackupFilesDir (never in a backup or a device transfer); only for the PC it was saved from ([owner], the
 * pairing's certificate fingerprint). The PC stays the owner of truth: everything here is replaced once it answers.
 */
class ChatCache(dir: File, private val owner: () -> String?) {
    private val file = File(dir, FILE)

    fun load(): ChatCacheRules.Snapshot? {
        val who = owner() ?: return null
        if (!file.isFile) return null
        return runCatching { WireJson.decodeFromString(ChatCacheRules.Snapshot.serializer(), file.readText()) }
            .onFailure { Log.w(TAG, "Cached chats unreadable; dropping them", it) }
            .getOrNull()
            ?.takeIf { it.v == ChatCacheRules.VERSION && it.owner == who }
    }

    @Synchronized
    fun save(snapshot: ChatCacheRules.Snapshot, expectedOwner: String? = owner()) {
        val who = expectedOwner ?: return clear()
        if (owner() != who) return
        runCatching {
            val tmp = File(file.parentFile, "$FILE.tmp")
            tmp.writeText(WireJson.encodeToString(ChatCacheRules.Snapshot.serializer(), snapshot.copy(owner = who)))
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        }.onFailure { Log.w(TAG, "Couldn't save chats", it) }
    }

    @Synchronized
    fun clear() {
        file.delete()
    }

    private companion object {
        const val TAG = "ChatCache"
        const val FILE = "chat-cache.json"
    }
}

/** What goes in the cache. Pure, so it can be unit tested. */
object ChatCacheRules {
    const val VERSION = 1
    /** Chats whose messages are kept (the most recently opened). */
    const val MAX_THREADS = 20
    /** Chats in the saved list. */
    const val MAX_CONVERSATIONS = 200
    /** The latest messages of each chat. */
    const val MAX_MESSAGES = 80
    /** An attachment thumbnail bigger than this is left out (the name and kind stay). */
    const val MAX_THUMB = 48_000

    @Serializable
    data class Thread(val id: String, val messages: List<ChatMessage>)

    @Serializable
    data class Snapshot(
        val v: Int = VERSION,
        val owner: String = "",
        val savedAt: Long = 0,
        val conversations: List<ConversationSummary> = emptyList(),
        val threads: List<Thread> = emptyList(),
    )

    /**
     * [opened]: chat ids, most recently opened first. Only the PC's own messages are kept: the phone's (held ones,
     * answers given offline) live in the outbox or are gone after a restart anyway, and the phone's thread isn't a chat.
     */
    fun snapshot(
        conversations: List<ConversationSummary>,
        threads: Map<String, List<ChatMessage>>,
        opened: List<String>,
        now: Long,
    ): Snapshot {
        val keep = opened.asSequence()
            .filter { it != ChatStore.LOCAL_ID && it in threads }
            .distinct()
            .take(MAX_THREADS)
            .mapNotNull { id ->
                val msgs = threads[id].orEmpty()
                    .filter { !OfflineRouting.isLocal(it) && (it.role == "user" || it.role == "assistant") }
                    .takeLast(MAX_MESSAGES)
                    .map(::slim)
                if (msgs.isEmpty()) null else Thread(id, msgs)
            }
            .toList()
        return Snapshot(
            savedAt = now,
            conversations = conversations.sortedByDescending { it.updatedAt }.take(MAX_CONVERSATIONS),
            threads = keep,
        )
    }

    private fun slim(m: ChatMessage): ChatMessage {
        val atts = m.attachments ?: return m
        if (atts.none { (it.thumb?.length ?: 0) > MAX_THUMB }) return m
        return m.copy(attachments = atts.map { if ((it.thumb?.length ?: 0) > MAX_THUMB) it.copy(thumb = null) else it })
    }
}
