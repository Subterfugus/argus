package dev.jarvis.app.tools

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.Notification
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.ContactsContract.PhoneLookup
import android.provider.Settings
import android.provider.Telephony
import android.service.notification.StatusBarNotification
import android.widget.Toast
import androidx.core.app.NotificationCompat

/**
 * Reading and replying to messages (phone_messages, phone_reply). Two sources: the SMS inbox (READ_SMS, asked
 * for the first time it's needed) and messaging-app notifications (MessagingStyle: sender, text and earlier
 * messages, plus the reply box). Only apps the user picked under Speaking up are read, nothing that looks
 * sensitive, and nothing is stored on disk except which messages were already read out. Messages are never
 * marked read in the messaging app.
 */
object MessageInbox {
    private const val PREFS = "jarvis.messages"
    private const val MAX_MSGS = 400
    private const val MAX_SEEN = 400
    private const val SMS_ROWS = 60
    private const val SMS_ROWS_BY_PERSON = 300

    private class Live(val target: ReplyTarget, val action: Notification.Action)

    private val recent = ArrayDeque<InMsg>()
    private val replies = LinkedHashMap<String, Live>()

    // ───────────── notifications (JarvisNotificationListener) ─────────────

    fun record(sbn: StatusBarNotification, app: String) {
        val n = sbn.notification ?: return
        val style = runCatching { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n) }.getOrNull()
        val messaging = style != null || n.category == Notification.CATEGORY_MESSAGE
        if (!messaging) return
        val extras = n.extras
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        val me = style?.user
        val msgs = style?.let { s ->
            (s.historicMessages + s.messages).map { m ->
                val p = m.person
                val mine = p == null || (me?.key != null && p.key == me.key) || (p.key == null && me?.name != null && p.name == me.name)
                StyleMsg(m.text?.toString().orEmpty(), m.timestamp, if (mine) null else p.name?.toString().orEmpty())
            }
        }
        val conversation = (style?.conversationTitle ?: extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE))?.toString()
        val group = style?.isGroupConversation == true
        val items = Messages.fromNotification(sbn.key, sbn.packageName, app, title, text, sbn.postTime, conversation, group, msgs)
        synchronized(recent) {
            for (m in items) {
                recent.removeAll { it.id == m.id }
                recent.addFirst(m)
            }
            while (recent.size > MAX_MSGS) recent.removeLast()
        }
        val action = replyAction(n) ?: return
        val chat = items.firstOrNull()?.chat ?: return
        val target = ReplyTarget(sbn.key, sbn.packageName, app, chat, items.filter { !it.mine }.map { it.sender }.toSet(), sbn.postTime)
        synchronized(replies) {
            replies.remove(sbn.key)
            replies[sbn.key] = Live(target, action)
            while (replies.size > 60) replies.remove(replies.keys.first())
        }
    }

    fun removed(key: String) {
        synchronized(replies) { replies.remove(key) }
    }

    /** The notification action with a free-text reply box (the "Reply" button). */
    private fun replyAction(n: Notification): Notification.Action? {
        val actions = n.actions ?: return null
        val typed = actions.filter { a -> a.remoteInputs?.any { it.allowFreeFormInput } == true }
        return typed.firstOrNull { it.semanticAction == Notification.Action.SEMANTIC_ACTION_REPLY } ?: typed.firstOrNull()
    }

    // ───────────── reading ─────────────

    private fun allowed(ctx: Context): Set<String>? = NoticeForwarder.settings(ctx)?.apps?.map { it.pkg }?.toSet()

    private fun liveKeys(): Set<String>? =
        JarvisNotificationListener.instance?.let { svc -> runCatching { svc.activeNotifications?.map { it.key }?.toSet() }.getOrNull() }

    fun canReadSms(ctx: Context) = ctx.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    /**
     * [thread] (the PC's catch_up, not in the tool's schema): every message of the chat [from] (or of every chat
     * with something unread), the user's own included, as JSON; [sinceHours] limits it to a time range.
     */
    fun read(ctx: Context, from: String?, limit: Int, contacts: ContactBook, thread: Boolean = false, sinceHours: Int? = null): ToolOutcome {
        val picked = allowed(ctx) ?: emptySet()
        val notes = mutableListOf<String>()
        val smsPkg = runCatching { Telephony.Sms.getDefaultSmsPackage(ctx) }.getOrNull()
        val smsApp = smsPkg?.let { label(ctx, it) } ?: "Messages"
        val sms = when {
            smsPkg == null || smsPkg !in picked -> {
                notes += "Texts aren't read: $smsApp isn't picked in Argus on the phone, Settings → Speaking up."
                emptyList()
            }
            canReadSms(ctx) -> readSms(ctx, smsPkg, smsApp, !from.isNullOrBlank())
            SmsPermissionActivity.declined(ctx) -> {
                notes += "Texts aren't read: allow it in Argus on the phone, Settings → Permissions → Read texts."
                emptyList()
            }
            else -> {
                SmsPermissionActivity.ask(ctx)
                notes += "Texts aren't read yet: I've asked for permission on the phone. Ask again once it's allowed."
                emptyList()
            }
        }
        if (!JarvisNotificationListener.isEnabled(ctx)) {
            notes += "Chat apps aren't read: turn on Notification access for Argus (Settings → Permissions)."
        } else if (picked.isEmpty()) {
            notes += "Chat apps aren't read: pick them in Argus on the phone, Settings → Speaking up."
        }
        val live = liveKeys()
        val notified = synchronized(recent) { recent.toList() }
            .filter { it.pkg in picked }
            .map { if (live != null) it.copy(unread = it.key in live) else it }
        val all = Messages.merge(sms, notified).filter { !NoticeFilter.isSensitive(it.pkg, it.app, it.chat, it.text) }
        val number = from?.takeIf { it.isNotBlank() }?.let { contacts.find(it)?.number }
        val now = System.currentTimeMillis()
        if (thread) {
            val since = sinceHours?.takeIf { it > 0 }?.let { now - it.coerceAtMost(24 * 30) * 3600_000L }
            val msgs = Messages.thread(all, from, number, since, now)
            markSeen(ctx, msgs.filter { !it.mine }.map { it.id })
            return ToolOutcome(true, Messages.threadJson(msgs, notes))
        }
        val chosen = Messages.select(all, from, number, seen(ctx), now, limit)
        markSeen(ctx, chosen.map { it.id })
        val canReply = synchronized(replies) { replies.values.map { it.target } }.filter { live == null || it.key in live }
        val body = when {
            chosen.isNotEmpty() -> Messages.format(chosen, { m -> canReply.any { it.pkg == m.pkg && it.chat.equals(m.chat, true) } }, now)
            !from.isNullOrBlank() -> "No recent messages from $from that I can read."
            else -> "No new messages."
        }
        // Nothing readable at all is a failure the model should pass on, not "No new messages".
        val readable = (smsPkg != null && smsPkg in picked && canReadSms(ctx)) || (JarvisNotificationListener.isEnabled(ctx) && picked.isNotEmpty())
        val lines = if (readable || chosen.isNotEmpty()) listOf(body) + notes else notes
        return ToolOutcome(readable || chosen.isNotEmpty(), lines.joinToString("\n"))
    }

    private fun label(ctx: Context, pkg: String): String? = runCatching {
        ctx.packageManager.getApplicationLabel(ctx.packageManager.getApplicationInfo(pkg, 0)).toString()
    }.getOrNull()

    private fun readSms(ctx: Context, pkg: String, app: String, byPerson: Boolean): List<InMsg> {
        val out = ArrayList<InMsg>()
        val names = HashMap<String, String?>()
        val cols = arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE, Telephony.Sms.READ)
        val max = if (byPerson) SMS_ROWS_BY_PERSON else SMS_ROWS
        runCatching {
            ctx.contentResolver.query(Telephony.Sms.Inbox.CONTENT_URI, cols, null, null, "${Telephony.Sms.DATE} DESC")?.use { c ->
                while (c.moveToNext() && out.size < max) {
                    val address = c.getString(1) ?: continue
                    val name = names.getOrPut(address) { contactName(ctx, address) }
                    Messages.fromSmsRow(c.getLong(0), address, c.getString(2).orEmpty(), c.getLong(3), c.getInt(4) != 0, name, pkg, app)?.let(out::add)
                }
            }
        }
        return out
    }

    private fun contactName(ctx: Context, number: String): String? {
        if (ctx.checkSelfPermission(Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) return null
        return runCatching {
            val uri = Uri.withAppendedPath(PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number))
            ctx.contentResolver.query(uri, arrayOf(PhoneLookup.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
        }.getOrNull()
    }

    // ───────────── read out already (Argus's own "read", not the app's) ─────────────

    private fun seen(ctx: Context): Set<String> =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("seen", "").orEmpty().split('\n').filter { it.isNotEmpty() }.toSet()

    private fun markSeen(ctx: Context, ids: List<String>) {
        if (ids.isEmpty()) return
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        synchronized(this) {
            val old = prefs.getString("seen", "").orEmpty().split('\n').filter { it.isNotEmpty() && it !in ids }
            prefs.edit().putString("seen", (old + ids).takeLast(MAX_SEEN).joinToString("\n")).apply()
        }
    }

    // ───────────── replying ─────────────

    fun reply(ctx: Context, to: String, app: String?, message: String): ToolOutcome {
        if (!JarvisNotificationListener.isEnabled(ctx)) {
            return ToolOutcome(false, "I can't reply in chat apps: turn on Notification access for Argus (Settings → Permissions).")
        }
        val picked = allowed(ctx) ?: emptySet()
        val live = liveKeys()
        val targets = synchronized(replies) { replies.values.toList() }.filter { it.target.pkg in picked && (live == null || it.target.key in live) }
        val where = app?.takeIf { it.isNotBlank() }?.let { " on $it" } ?: ""
        return when (val r = Messages.resolve(targets.map { it.target }, to, app)) {
            Messages.Resolution.None -> ToolOutcome(
                false,
                "There's no open conversation with $to$where to reply to: it needs its notification still showing on the phone. For a text message, use phone_send_sms.",
            )
            is Messages.Resolution.Ambiguous -> ToolOutcome(false, "More than one conversation fits $to: ${r.options.joinToString(", ") { "${it.chat} (${it.app})" }}. Which one?")
            is Messages.Resolution.Found -> {
                val live1 = targets.first { it.target.key == r.target.key }
                send(ctx, live1.action, message)?.let { ToolOutcome(false, "The reply to ${r.target.chat} on ${r.target.app} didn't go: $it.") }
                    ?: ToolOutcome(true, "Replied to ${r.target.chat} on ${r.target.app}: “$message”")
            }
        }
    }

    /** Fills the notification's reply box and presses send. Returns why it failed, or null. */
    private fun send(ctx: Context, action: Notification.Action, message: String): String? {
        val inputs = action.remoteInputs?.filter { it.allowFreeFormInput }?.takeIf { it.isNotEmpty() } ?: return "the app's reply box is gone"
        val intent = Intent().addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
        val results = Bundle().apply { inputs.forEach { putCharSequence(it.resultKey, message) } }
        RemoteInput.addResultsToIntent(inputs.toTypedArray(), intent, results)
        RemoteInput.setResultsSource(intent, RemoteInput.SOURCE_FREE_FORM_INPUT)
        return try {
            action.actionIntent.send(ctx, 0, intent)
            null
        } catch (_: PendingIntent.CanceledException) {
            "the app closed that conversation's reply box"
        } catch (e: Exception) {
            e.message ?: "Android refused it"
        }
    }
}

/**
 * Asks for READ_SMS the first time Argus needs it, in plain words first. "Not now" is remembered, so Argus
 * doesn't ask again (Settings → Permissions → Read texts still can). Sideloaded apps may get no dialog at all
 * (Android's "restricted settings"): then it opens the app's settings page with how to allow it.
 */
class SmsPermissionActivity : Activity() {
    private var askedAt = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (dev.jarvis.app.BuildConfig.SHOW_WHEN_LOCKED) setShowWhenLocked(true) // the verify build, on a locked test phone
        if (MessageInbox.canReadSms(this)) return finish()
        AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Read your texts?")
            .setMessage("So you can ask Argus things like “what did Mom say?”. Texts are read only when you ask, and never marked as read.")
            .setPositiveButton("Allow") { _, _ ->
                askedAt = SystemClock.elapsedRealtime()
                requestPermissions(arrayOf(Manifest.permission.READ_SMS), 1)
            }
            .setNegativeButton("Not now") { _, _ ->
                prefs(this).edit().putBoolean(DECLINED, true).apply()
                finish()
            }
            .setOnCancelListener { finish() }
            .show()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val granted = grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            prefs(this).edit().putBoolean(DECLINED, true).apply()
            if (SystemClock.elapsedRealtime() - askedAt < 600 && !shouldShowRequestPermissionRationale(Manifest.permission.READ_SMS)) {
                Toast.makeText(this, "Android didn't ask. Open Permissions → SMS → Allow. If it's greyed out, tap ⋮ at the top right → Allow restricted settings first.", Toast.LENGTH_LONG).show()
                runCatching {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
        }
        finish()
    }

    companion object {
        private const val DECLINED = "smsDeclined"
        private fun prefs(ctx: Context) = ctx.getSharedPreferences("jarvis.messages", Context.MODE_PRIVATE)

        fun declined(ctx: Context) = prefs(ctx).getBoolean(DECLINED, false)

        fun ask(ctx: Context) {
            Launcher.start(ctx, Intent(ctx, SmsPermissionActivity::class.java), "Let Argus read your texts")
        }
    }
}
