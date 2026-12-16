package dev.jarvis.app.tools

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.text.format.DateUtils
import androidx.core.app.NotificationManagerCompat

/**
 * Keeps a short in-memory history of incoming notifications so Argus can answer
 * "what did I miss?". Nothing is persisted. Besides the phone_notifications tool, only what
 * [NoticeFilter] lets through (apps the user picked, deliveries; never anything sensitive) is
 * handed to the PC's notice engine by [NoticeForwarder].
 */
class JarvisNotificationListener : NotificationListenerService() {

    data class Item(val key: String, val app: String, val title: String, val text: String, val postedAt: Long, val pkg: String = "")

    override fun onListenerConnected() {
        instance = this
        runCatching { activeNotifications?.forEach { record(it, forward = false) } }
        currentDnd()?.let { NoticeForwarder.dnd(this, it) }
    }

    override fun onListenerDisconnected() {
        if (instance === this) instance = null
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) = record(sbn, forward = true)

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        runCatching { NoticeForwarder.removed(this, sbn.key) }
        MessageInbox.removed(sbn.key)
    }

    override fun onInterruptionFilterChanged(interruptionFilter: Int) {
        runCatching { NoticeForwarder.dnd(this, interruptionFilter != INTERRUPTION_FILTER_ALL && interruptionFilter != INTERRUPTION_FILTER_UNKNOWN) }
    }

    private fun record(sbn: StatusBarNotification, forward: Boolean) {
        val n = sbn.notification ?: return
        if (sbn.packageName == packageName) return
        if (sbn.isOngoing || n.flags and Notification.FLAG_GROUP_SUMMARY != 0) return
        if (n.category in IGNORED_CATEGORIES) return
        val extras = n.extras
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val text = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT))
            ?.toString()?.trim().orEmpty()
        if (title.isEmpty() && text.isEmpty()) return
        val app = runCatching {
            packageManager.getApplicationLabel(packageManager.getApplicationInfo(sbn.packageName, 0)).toString()
        }.getOrDefault(sbn.packageName)
        runCatching { MessageInbox.record(sbn, app) }
        synchronized(history) {
            history.removeAll { it.key == sbn.key }
            history.addFirst(Item(sbn.key, app, title, text, sbn.postTime, sbn.packageName))
            while (history.size > MAX) history.removeLast()
        }
        if (forward) {
            val conversation = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString()
            runCatching { NoticeForwarder.posted(this, sbn.key, sbn.packageName, app, title, text, sbn.postTime, n.category, conversation) }
            if (!NoticeFilter.isClock(sbn.packageName, n.category)) {
                runCatching { MoneyForwarder.posted(this, sbn.key, sbn.packageName, app, title, text, sbn.postTime) }
            }
        }
    }

    companion object {
        private const val MAX = 60
        private val IGNORED_CATEGORIES = setOf(
            Notification.CATEGORY_SERVICE, Notification.CATEGORY_TRANSPORT, Notification.CATEGORY_PROGRESS,
            Notification.CATEGORY_SYSTEM, Notification.CATEGORY_STATUS,
        )
        private val history = ArrayDeque<Item>()

        @Volatile
        var instance: JarvisNotificationListener? = null
            private set

        fun isEnabled(ctx: Context): Boolean =
            NotificationManagerCompat.getEnabledListenerPackages(ctx).contains(ctx.packageName)

        fun component(ctx: Context) = ComponentName(ctx, JarvisNotificationListener::class.java)

        /** Do Not Disturb on, off, or null when the listener isn't running. */
        fun currentDnd(): Boolean? = instance?.let { svc ->
            runCatching { svc.currentInterruptionFilter }.getOrNull()?.let {
                it != NotificationListenerService.INTERRUPTION_FILTER_ALL && it != NotificationListenerService.INTERRUPTION_FILTER_UNKNOWN
            }
        }

        /** Apps that posted notifications recently (package to label), newest first, for the digest's app picker. */
        fun recentApps(): List<Pair<String, String>> =
            synchronized(history) { history.toList() }.filter { it.pkg.isNotBlank() }.distinctBy { it.pkg }.map { it.pkg to it.app }

        /** A spoken-friendly summary of recent notifications. */
        fun summarize(ctx: Context, limit: Int = 8): Pair<Boolean, String> {
            if (!isEnabled(ctx)) {
                return false to "I can't read notifications yet — turn on notification access for Argus in Settings › Permissions."
            }
            val live = instance?.let { svc -> runCatching { svc.activeNotifications?.map { it.key }?.toSet() }.getOrNull() }
            val items = synchronized(history) { history.toList() }
                .filter { live == null || it.key in live || System.currentTimeMillis() - it.postedAt < 6 * 3600_000 }
                .take(limit.coerceIn(1, 20))
            if (items.isEmpty()) return true to "No new notifications."
            val now = System.currentTimeMillis()
            val lines = items.joinToString("\n") { item ->
                val ago = DateUtils.getRelativeTimeSpanString(item.postedAt, now, DateUtils.MINUTE_IN_MILLIS, DateUtils.FORMAT_ABBREV_RELATIVE)
                val body = listOf(item.title, item.text).filter { it.isNotBlank() }.joinToString(": ").take(160)
                "• ${item.app} — $body ($ago)"
            }
            val count = items.size
            return true to "$count recent notification${if (count == 1) "" else "s"}:\n$lines"
        }
    }
}
