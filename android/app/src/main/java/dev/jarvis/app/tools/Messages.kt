package dev.jarvis.app.tools

import dev.jarvis.app.offline.Fuzzy
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** One incoming message Argus can read out (phone_messages). Never stored on disk. */
data class InMsg(
    /** "sms:<row id>" or "n:<hash>" (a messaging app's notification). */
    val id: String,
    /** From the SMS inbox: replies go through phone_send_sms. */
    val sms: Boolean,
    val pkg: String,
    val app: String,
    /** Who a reply goes to: the contact, number or group name. */
    val chat: String,
    /** Who wrote it (the same as [chat] outside groups). */
    val sender: String,
    val text: String,
    val at: Long,
    /** Still unread in the messaging app (SMS read = 0; a notification still showing). */
    val unread: Boolean,
    val group: Boolean = false,
    /** The notification it came from, "" for SMS rows. */
    val key: String = "",
    /** The SMS sender's number, "" otherwise. */
    val number: String = "",
    /** Written by the user (a MessagingStyle message with no sender). Kept for catch-ups ("did I answer?"), never read out as new. */
    val mine: Boolean = false,
)

/** A conversation whose notification has a reply box (RemoteInput). */
data class ReplyTarget(val key: String, val pkg: String, val app: String, val chat: String, val senders: Set<String>, val postedAt: Long)

/** A MessagingStyle message: [sender] null = written by the user. */
data class StyleMsg(val text: String, val at: Long, val sender: String?)

/**
 * The pure half of reading and replying to messages: parsing notification and SMS rows, picking what to read,
 * the compact result text the model sees (with how to reply), and which live conversation a reply is for.
 */
object Messages {
    /** "Any new texts?" only looks this far back. */
    const val NEW_WINDOW_MS = 3 * 24 * 3600_000L
    const val DEFAULT_LIMIT = 5
    const val MAX_LIMIT = 10
    private const val MATCH = 0.8
    /** Kept per message (a long group message isn't cut short for a catch-up); the read-out shows [SHOWN_MAX]. */
    private const val TEXT_MAX = 1500
    private const val SHOWN_MAX = 300
    /** A catch-up (thread mode) reads at most this many messages of one chat. */
    const val THREAD_MAX = 120
    private val COUNT_SUFFIX = Regex("\\s*[(:]\\s*\\d+\\s+(new\\s+)?messages?\\)?\\s*$", RegexOption.IGNORE_CASE)

    fun cleanName(s: String): String = s.replace(COUNT_SUFFIX, "").replace(Regex("\\s+"), " ").trim()

    /** How well a spoken name ("mom", "Alex") fits a chat or sender name, 0..1. */
    fun nameScore(query: String, name: String): Double {
        if (name.isBlank()) return 0.0
        // "mom" is the chat called Mom (or Mum, Mama…), never Max or Mark by a prefix.
        return dev.jarvis.app.offline.ContactPick.score(query, name)
    }

    private fun digits(s: String) = s.filter { it.isDigit() }

    /** Same phone number, ignoring formatting and the country code. */
    fun sameNumber(a: String, b: String): Boolean {
        val x = digits(a)
        val y = digits(b)
        if (x.length < 7 || y.length < 7) return false
        return x.takeLast(9) == y.takeLast(9) || x.takeLast(7) == y.takeLast(7) && minOf(x.length, y.length) <= 8
    }

    fun matches(query: String, m: InMsg, number: String? = null): Boolean =
        nameScore(query, m.chat) >= MATCH || nameScore(query, m.sender) >= MATCH ||
            (m.number.isNotEmpty() && (sameNumber(query, m.number) || (number != null && sameNumber(number, m.number))))

    private fun hash(s: String): String = (s.hashCode().toLong() and 0xffffffffL).toString(36)

    /**
     * The incoming messages in one notification. MessagingStyle gives each message with its own sender and time;
     * a plain notification is one message from its title. The user's own messages are left out.
     */
    fun fromNotification(
        key: String, pkg: String, app: String, title: String, text: String, postedAt: Long,
        conversation: String?, group: Boolean, style: List<StyleMsg>?, live: Boolean = true,
    ): List<InMsg> {
        if (style == null) {
            val who = cleanName(title)
            val body = text.trim()
            if (who.isEmpty() || body.isEmpty()) return emptyList()
            val chat = conversation?.let(::cleanName)?.takeIf { it.isNotEmpty() } ?: who
            return listOf(InMsg("n:" + hash("$pkg|$chat|$body"), false, pkg, app, chat, who, body.take(TEXT_MAX), postedAt, live, group, key))
        }
        val incoming = style.filter { it.sender != null && it.text.isNotBlank() }
        if (incoming.isEmpty()) return emptyList()
        // Some apps don't flag group chats; several people writing in one conversation is one.
        val isGroup = group || incoming.map { cleanName(it.sender!!) }.distinct().size > 1
        val chat = conversation?.let(::cleanName)?.takeIf { it.isNotEmpty() }
            ?: cleanName(incoming.last().sender!!).ifEmpty { cleanName(title) }
        // The user's own replies in the same notification, so a catch-up knows what they already answered.
        return style.filter { it.text.isNotBlank() }.map {
            val mine = it.sender == null
            val who = if (mine) "Me" else cleanName(it.sender!!).ifEmpty { chat }
            val at = if (it.at > 0) it.at else postedAt
            InMsg("n:" + hash("$pkg|$chat|$who|$at|${it.text}"), false, pkg, app, chat, who, it.text.trim().take(TEXT_MAX), at, live && !mine, isGroup, key, mine = mine)
        }
    }

    /** One SMS inbox row. [name] = the contact's name, null when the number isn't saved. */
    fun fromSmsRow(id: Long, address: String, body: String, date: Long, read: Boolean, name: String?, pkg: String, app: String): InMsg? {
        val text = body.trim()
        if (text.isEmpty() || address.isBlank()) return null
        val who = name?.trim()?.takeIf { it.isNotEmpty() } ?: address.trim()
        return InMsg("sms:$id", true, pkg, app, who, who, text.take(TEXT_MAX), date, !read, number = address.trim())
    }

    /** SMS rows plus notification messages, newest first. A notification showing an SMS that's in the inbox is dropped. */
    fun merge(sms: List<InMsg>, notified: List<InMsg>): List<InMsg> {
        val extra = notified.filter { n ->
            sms.none { s -> s.text == n.text && kotlin.math.abs(s.at - n.at) < 10 * 60_000 && (s.chat == n.chat || s.number.isNotEmpty() && sameNumber(s.number, n.chat)) }
        }
        return (sms + extra).distinctBy { it.id }.sortedByDescending { it.at }
    }

    /** By person: their latest messages. Without: new ones (unread in the app and not read out yet). */
    fun select(all: List<InMsg>, from: String?, number: String?, seen: Set<String>, now: Long, limit: Int): List<InMsg> {
        val n = limit.coerceIn(1, MAX_LIMIT)
        val newest = all.filter { !it.mine }.sortedByDescending { it.at }
        return if (!from.isNullOrBlank()) newest.filter { matches(from, it, number) }.take(n)
        else newest.filter { it.unread && it.id !in seen && now - it.at < NEW_WINDOW_MS }.take(n)
    }

    fun ago(at: Long, now: Long): String {
        val m = ((now - at).coerceAtLeast(0) / 60_000).toInt()
        return when {
            m < 1 -> "just now"
            m < 60 -> "$m min ago"
            m < 24 * 60 -> "${m / 60} h ago"
            m < 48 * 60 -> "yesterday"
            else -> "${m / (24 * 60)} days ago"
        }
    }

    private fun q(s: String) = "\"" + s.replace("\"", "'") + "\""

    /**
     * Compact text for the model, one block per conversation (newest first), each with how to reply:
     *
     *     Mom (Messages, text) — reply: phone_send_sms contact="Mom"
     *     - 5 min ago: Are you coming for dinner?
     */
    fun format(picked: List<InMsg>, canReply: (InMsg) -> Boolean, now: Long): String {
        val groups = LinkedHashMap<Triple<Boolean, String, String>, MutableList<InMsg>>()
        for (m in picked) groups.getOrPut(Triple(m.sms, m.pkg, m.chat.lowercase())) { mutableListOf() } += m
        var replyable = false
        val blocks = groups.values.joinToString("\n") { ms ->
            val m = ms.first()
            val how = when {
                m.sms -> "reply: phone_send_sms contact=${q(m.chat)}"
                canReply(m) -> "reply: phone_reply to=${q(m.chat)} app=${q(m.app)}"
                else -> "can't reply from here"
            }
            val kind = if (m.sms) "${m.app}, text" else if (m.group) "${m.app} group" else m.app
            val head = "${m.chat} ($kind) — $how"
            val lines = ms.joinToString("\n") { x ->
                val by = if (x.group && x.sender != x.chat) ", ${x.sender}" else ""
                val t = x.text.replace('\n', ' ')
                "- ${ago(x.at, now)}$by: ${if (t.length > SHOWN_MAX) t.take(SHOWN_MAX).trimEnd() + "…" else t}"
            }
            if (m.sms || canReply(m)) replyable = true
            "$head\n$lines"
        }
        return if (replyable) "$blocks\n$REPLY_HINT" else blocks
    }

    /**
     * A catch-up of one chat (or, with no [from], every chat with something unread): its messages including the
     * user's own, oldest first. With [sinceMs] the messages after it; without, everything from a little before
     * the first unread message (or the last day when nothing is unread), so the summary has context.
     */
    fun thread(all: List<InMsg>, from: String?, number: String?, sinceMs: Long?, now: Long, limit: Int = THREAD_MAX): List<InMsg> {
        val pool = if (!from.isNullOrBlank()) all.filter { matches(from, it, number) } else all
        val byChat = pool.groupBy { Triple(it.sms, it.pkg, it.chat.lowercase()) }
        val out = ArrayList<InMsg>()
        for ((_, msgs) in byChat) {
            val sorted = msgs.sortedBy { it.at }
            val picked = when {
                sinceMs != null -> sorted.filter { it.at >= sinceMs }
                else -> {
                    val firstUnread = sorted.indexOfFirst { it.unread && !it.mine }
                    when {
                        firstUnread >= 0 -> sorted.drop(maxOf(0, firstUnread - 3))
                        from.isNullOrBlank() -> emptyList()
                        else -> sorted.filter { now - it.at < 24 * 3600_000L }.ifEmpty { sorted.takeLast(10) }
                    }
                }
            }
            out += picked
        }
        return out.sortedBy { it.at }.takeLast(limit.coerceIn(1, THREAD_MAX))
    }

    /** [thread]'s messages as JSON for the PC's catch_up: {"chats":[{chat, app, group, messages:[{from, time, text, mine}]}], "notes":[…]}. */
    fun threadJson(msgs: List<InMsg>, notes: List<String>): String = buildJsonObject {
        putJsonArray("chats") {
            for ((_, ms) in msgs.groupBy { Triple(it.sms, it.pkg, it.chat.lowercase()) }) {
                val m = ms.first()
                addJsonObject {
                    put("chat", m.chat)
                    put("app", m.app)
                    put("group", ms.any { it.group })
                    putJsonArray("messages") {
                        for (x in ms.sortedBy { it.at }) addJsonObject {
                            put("from", x.sender)
                            put("time", x.at)
                            put("text", x.text)
                            if (x.mine) put("mine", true)
                            if (x.unread) put("unread", true)
                        }
                    }
                }
            }
        }
        putJsonArray("notes") { notes.forEach { add(JsonPrimitive(it)) } }
    }.toString()

    /** Small models read a bare "Reply: sounds good" as chat; this says it's a send (the card still confirms it). */
    const val REPLY_HINT = "If the user now says \"reply …\" or \"tell him/her …\", send their words with the reply line above (the first conversation if they name no one)."

    sealed interface Resolution {
        data class Found(val target: ReplyTarget) : Resolution
        data class Ambiguous(val options: List<ReplyTarget>) : Resolution
        data object None : Resolution
    }

    fun appMatches(app: String, t: ReplyTarget): Boolean {
        val a = Fuzzy.normalize(app).replace(" ", "")
        if (a.isEmpty()) return true
        return Fuzzy.score(app, t.app) >= MATCH || t.pkg.lowercase().replace(".", "").contains(a)
    }

    /** Which live conversation "reply to [to] on [app]" means. A close tie between different chats is never guessed. */
    fun resolve(targets: List<ReplyTarget>, to: String, app: String?): Resolution {
        val pool = targets.filter { app.isNullOrBlank() || appMatches(app, it) }
        val scored = pool.map { t -> t to maxOf(nameScore(to, t.chat), t.senders.maxOfOrNull { nameScore(to, it) } ?: 0.0) }
            .filter { it.second >= MATCH }
            .sortedWith(compareByDescending<Pair<ReplyTarget, Double>> { it.second }.thenByDescending { it.first.postedAt })
        if (scored.isEmpty()) return Resolution.None
        val best = scored.first()
        val rivals = scored.drop(1).filter { best.second - it.second < 0.05 && !(it.first.pkg == best.first.pkg && it.first.chat.equals(best.first.chat, true)) }
        return if (rivals.isEmpty()) Resolution.Found(best.first) else Resolution.Ambiguous(listOf(best.first) + rivals.map { it.first })
    }
}
