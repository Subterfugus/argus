package dev.jarvis.app.service

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import dev.jarvis.app.Graph
import dev.jarvis.app.MainActivity
import dev.jarvis.app.R
import dev.jarvis.app.assistant.ApprovalNotices
import dev.jarvis.app.assistant.ChatStore
import dev.jarvis.app.assistant.OwnTurns
import dev.jarvis.app.assistant.ReplyNotices
import dev.jarvis.app.graph
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConfirmRequest
import dev.jarvis.app.net.ConfirmResolved
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.net.isConnected
import dev.jarvis.app.tools.AppVisibility
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Replies and approval requests that arrive while no Argus screen is up become notifications:
 *  - a finished reply to a turn started on THIS phone (never one started on the PC), one notification per chat that
 *    is replaced by the next, with an inline Reply that sends into the same chat;
 *  - an approval the PC is waiting for, which opens Argus on the confirm sheet, with Decline and (unless only the PC
 *    may approve it) Approve, which Android runs only after the phone is unlocked. Cleared when answered or expired.
 */
class PhoneNotices(private val ctx: Context, private val g: Graph, private val scope: CoroutineScope) {
    /** Requests the PC is waiting on, as far as this phone knows. */
    private val pending = LinkedHashMap<String, ConfirmRequest>()
    /** Posted (or about to be): confirmId → the job that posts it. */
    private val active = HashMap<String, Job?>()
    /** What each chat's notification shows: the latest exchange. */
    private val lines = HashMap<String, List<Line>>()

    private data class Line(val text: String, val at: Long, val mine: Boolean)

    fun start(foreground: Flow<Boolean>) {
        scope.launch { g.assistant.ownReplies.collect { (m, e) -> onReply(m, e) } }
        scope.launch {
            g.store.applied.collect { ev ->
                when (ev.ev) {
                    Events.CONFIRM_REQUEST -> ev.data?.let { runCatching { WireJson.decodeFromJsonElement(ConfirmRequest.serializer(), it) }.getOrNull() }
                        ?.let { pending[it.confirmId] = it }
                    Events.CONFIRM_RESOLVED -> ev.data?.let { runCatching { WireJson.decodeFromJsonElement(ConfirmResolved.serializer(), it) }.getOrNull() }
                        ?.let { pending.remove(it.confirmId) }
                    else -> return@collect
                }
                reconcile()
            }
        }
        // What the PC still waits on at connect time is authoritative: drop what was answered while away.
        scope.launch {
            g.client.welcome.collect { w ->
                val list = w?.pendingConfirms ?: return@collect
                pending.clear()
                list.forEach { pending[it.confirmId] = it }
                reconcile()
            }
        }
        scope.launch { foreground.collect { reconcile() } }
    }

    // ───────────────────────────── Replies ─────────────────────────────

    private fun onReply(m: ChatMessage, e: OwnTurns.Entry) {
        val viewing = g.store.currentId.value == m.conversationId
        if (!ReplyNotices.shouldNotify(own = true, foreground = AppVisibility.foreground, fromOutbox = e.fromOutbox, viewingThatChat = viewing)) {
            cancelReply(m.conversationId)
            return
        }
        val body = ReplyNotices.body(m)
        if (body.isBlank()) return
        val chat = m.conversationId
        val asked = e.userText.takeIf { it.isNotBlank() }?.let { Line(it, e.startedAt, mine = true) }
        val prior = lines[chat].orEmpty().filter { it.mine && asked == null }.takeLast(1)
        lines[chat] = listOfNotNull(*prior.toTypedArray(), asked, Line(body, System.currentTimeMillis(), mine = false))
        post(chat, alert = true)
    }

    /** The user replied from the notification: show it there at once, and send it into the same chat. */
    /** [done] runs once the reply is on its way (the PC has it, or the phone answered it), at most ~9 s later. */
    fun replyFromNotification(chat: String, text: String, done: () -> Unit = {}) {
        val t = text.trim()
        if (t.isEmpty()) return done()
        lines[chat] = (lines[chat].orEmpty() + Line(t, System.currentTimeMillis(), mine = true)).takeLast(4)
        post(chat, alert = false)
        // Keep the PC connection wanted while it reaches the PC (the turn holds it after that).
        val release = g.holdConnection()
        scope.launch {
            delay(20_000)
            release()
        }
        g.store.setCurrent(chat)
        g.assistant.submit(t, voice = false)
        scope.launch {
            try {
                withTimeoutOrNull(9_000) { g.assistant.sending.first { !it } }
            } finally {
                done()
            }
        }
    }

    private fun post(chat: String, alert: Boolean) {
        if (!canPost()) return
        val shown = lines[chat].orEmpty()
        val jarvis = Person.Builder().setName(g.store.settings.value?.persona?.name?.ifBlank { null } ?: "Argus").setKey("jarvis").build()
        val me = Person.Builder().setName("You").build()
        val style = Notification.MessagingStyle(me)
        g.store.conversations.value.firstOrNull { it.id == chat }?.title?.takeIf { it.isNotBlank() }?.let { style.setConversationTitle(it) }
        shown.forEach { style.addMessage(Notification.MessagingStyle.Message(it.text, it.at, if (it.mine) null else jarvis)) }
        val code = REQ_REPLY + (chat.hashCode() and 0xFFFF) * 4
        val reply = PendingIntent.getBroadcast(
            ctx, code,
            Intent(ctx, ReplyActionReceiver::class.java).setAction(ReplyActionReceiver.ACTION_REPLY).putExtra(EXTRA_CHAT, chat),
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val action = Notification.Action.Builder(Icon.createWithResource(ctx, R.drawable.ic_stat_jarvis), "Reply", reply)
            .addRemoteInput(RemoteInput.Builder(ReplyActionReceiver.KEY_TEXT).setLabel("Reply to Argus").build())
            .setSemanticAction(Notification.Action.SEMANTIC_ACTION_REPLY)
            .setAllowGeneratedReplies(false)
            // A reply runs a turn on the PC: never from a locked phone without unlocking it first.
            .setAuthenticationRequired(true)
            .build()
        val last = shown.lastOrNull { !it.mine }?.text.orEmpty()
        val n = Notification.Builder(ctx, Notifications.CH_REPLIES)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setColor(ACCENT)
            .setStyle(style)
            .setContentText(last)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setContentIntent(open(chat, code + 1))
            .setDeleteIntent(
                PendingIntent.getBroadcast(
                    ctx, code + 2,
                    Intent(ctx, ReplyActionReceiver::class.java).setAction(ReplyActionReceiver.ACTION_CLEARED).putExtra(EXTRA_CHAT, chat),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                ),
            )
            .setAutoCancel(true)
            .setOnlyAlertOnce(!alert)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(
                Notification.Builder(ctx, Notifications.CH_REPLIES).setSmallIcon(R.drawable.ic_stat_jarvis).setColor(ACCENT)
                    .setContentTitle("Argus replied").build(),
            )
            .addAction(action)
            .build()
        nm().notify(TAG_REPLY + chat, ID_REPLY, n)
    }

    fun cancelReply(chat: String) {
        lines.remove(chat)
        nm().cancel(TAG_REPLY + chat, ID_REPLY)
    }

    // ───────────────────────────── Approvals ─────────────────────────────

    private fun reconcile() {
        val now = System.currentTimeMillis()
        pending.values.removeAll { it.expiresAt in 1..now }
        val plan = ApprovalNotices.plan(pending.values, active.keys, AppVisibility.foreground, now) { chat ->
            chat.isNotBlank() && g.assistant.ownTurns.owns(chat, now)
        }
        for (id in plan.cancel) {
            active.remove(id)?.cancel()
            nm().cancel(TAG_APPROVAL + id, ID_APPROVAL)
        }
        for ((id, wait) in plan.schedule) {
            active[id] = scope.launch {
                if (wait > 0) delay(wait)
                val c = pending[id]
                if (c == null || AppVisibility.foreground) {
                    active.remove(id)
                    return@launch
                }
                postApproval(c)
                // Expired unanswered: the notification has already timed out; forget it.
                if (c.expiresAt > 0) {
                    delay((c.expiresAt - System.currentTimeMillis()).coerceAtLeast(0))
                    pending.remove(id)
                    reconcile()
                }
            }
        }
    }

    private fun postApproval(c: ConfirmRequest) {
        if (!canPost()) return
        val code = REQ_APPROVAL + (c.confirmId.hashCode() and 0xFFFF) * 4
        val pcOnly = ApprovalNotices.pcOnly(c)
        val decline = PendingIntent.getBroadcast(
            ctx, code,
            Intent(ctx, ApprovalActionReceiver::class.java).setAction(ApprovalActionReceiver.ACTION_DECLINE).putExtra(EXTRA_CONFIRM, c.confirmId),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val b = Notification.Builder(ctx, Notifications.CH_APPROVALS)
            .setSmallIcon(R.drawable.ic_stat_jarvis)
            .setColor(ACCENT)
            .setContentTitle(c.title.ifBlank { "Argus needs your approval" })
            .setSubText(if (pcOnly) "Approve on your PC" else "Needs your approval")
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(open(c.conversationId.ifBlank { null }, code + 1))
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(
                Notification.Builder(ctx, Notifications.CH_APPROVALS).setSmallIcon(R.drawable.ic_stat_jarvis).setColor(ACCENT)
                    .setContentTitle("Argus needs your approval").build(),
            )
            .addAction(Notification.Action.Builder(null, "Decline", decline).build())
        if (!pcOnly) {
            // The sheet's rule: what this phone may approve there it may approve here, once the phone is unlocked.
            val approve = PendingIntent.getBroadcast(
                ctx, code + 3,
                Intent(ctx, ApprovalActionReceiver::class.java).setAction(ApprovalActionReceiver.ACTION_APPROVE).putExtra(EXTRA_CONFIRM, c.confirmId),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            b.addAction(Notification.Action.Builder(null, "Approve", approve).setAuthenticationRequired(true).build())
        }
        if (c.detail.isNotBlank()) b.setContentText(c.detail).setStyle(Notification.BigTextStyle().bigText(c.detail))
        if (c.expiresAt > 0) b.setTimeoutAfter((c.expiresAt - System.currentTimeMillis()).coerceAtLeast(1_000))
        nm().notify(TAG_APPROVAL + c.confirmId, ID_APPROVAL, b.build())
    }

    /** Answered from the notification (Android delivers Approve only after the phone was unlocked): tell the PC. */
    fun respond(confirmId: String, approved: Boolean, done: () -> Unit) {
        nm().cancel(TAG_APPROVAL + confirmId, ID_APPROVAL)
        active.remove(confirmId)?.cancel()
        scope.launch {
            val release = g.holdConnection()
            try {
                if (!confirmId.startsWith(ChatStore.TEST_PREFIX)) {
                    g.client.reconnectNow()
                    withTimeoutOrNull(8_000) { g.client.state.first { it.isConnected } }
                }
                val ok = runCatching { g.store.respondConfirm(confirmId, approved) }.isSuccess
                if (!ok) Notifications.postAlert(ctx, if (approved) "Couldn't approve" else "Couldn't decline", "Your PC is out of reach. Open Argus to answer it.")
            } finally {
                release()
                done()
            }
        }
    }

    // ───────────────────────────── Shared ─────────────────────────────

    private fun open(chat: String?, requestCode: Int): PendingIntent =
        if (chat != null && chat != ChatStore.LOCAL_ID) {
            Notifications.openConversation(ctx, chat, requestCode)
        } else {
            PendingIntent.getActivity(
                ctx, requestCode,
                Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }

    private fun canPost() = ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun nm() = ctx.getSystemService(NotificationManager::class.java)

    internal fun cleared(chat: String) {
        lines.remove(chat)
    }

    companion object {
        private const val ACCENT = 0xFF8FD3FF.toInt()
        private const val ID_REPLY = 3
        private const val ID_APPROVAL = 4
        private const val TAG_REPLY = "reply:"
        private const val TAG_APPROVAL = "approval:"
        private const val REQ_REPLY = 1_000_000
        private const val REQ_APPROVAL = 2_000_000
        const val EXTRA_CHAT = "chat"
        const val EXTRA_CONFIRM = "confirmId"
    }
}

/** Inline Reply on a reply notification, and its dismissal. */
class ReplyActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val chat = intent.getStringExtra(PhoneNotices.EXTRA_CHAT) ?: return
        val notices = context.graph.notices
        when (intent.action) {
            ACTION_REPLY -> {
                val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(KEY_TEXT)?.toString() ?: return
                // Like Decline: keep the process alive until the reply has reached the PC (or been answered here),
                // or with the persistent connection off it may only go when the app is next opened.
                val pending = goAsync()
                notices.replyFromNotification(chat, text) { pending.finish() }
            }
            ACTION_CLEARED -> notices.cleared(chat)
        }
    }

    companion object {
        const val ACTION_REPLY = "dev.jarvis.app.action.REPLY"
        const val ACTION_CLEARED = "dev.jarvis.app.action.REPLY_CLEARED"
        const val KEY_TEXT = "text"
    }
}

/** Decline or Approve on an approval notification. */
class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val approved = when (intent.action) {
            ACTION_DECLINE -> false
            ACTION_APPROVE -> true
            else -> return
        }
        val id = intent.getStringExtra(PhoneNotices.EXTRA_CONFIRM) ?: return
        val pending = goAsync()
        context.graph.notices.respond(id, approved) { pending.finish() }
    }

    companion object {
        const val ACTION_DECLINE = "dev.jarvis.app.action.APPROVAL_DECLINE"
        const val ACTION_APPROVE = "dev.jarvis.app.action.APPROVAL_APPROVE"
    }
}
