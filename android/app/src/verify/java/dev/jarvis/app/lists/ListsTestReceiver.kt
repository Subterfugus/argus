package dev.jarvis.app.lists

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import dev.jarvis.app.assistant.ChatStore
import dev.jarvis.app.graph
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.Sources
import dev.jarvis.app.offline.OfflineResponse
import dev.jarvis.app.reminders.Backups
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Verify builds only. Exercises the offline lists and "remind me" without touching the PC:
 *   am broadcast -n dev.jarvis.app/.lists.ListsTestReceiver --es op offline --ez on true|false
 *       (lists act as if the PC can't be reached: nothing sent, its updates ignored; off = sync now)
 *   … --es op say --es text "remind me in 2 minutes to stretch"
 *       (the offline assistant answers on Home; a reminder it sets is phone-only and never handed to the PC)
 *   … --es op testids --ez on true|false
 *       ("remind me" said in the app's own UI makes phone-only test reminders, never handed to the PC)
 *   … --es op reset      (forget the saved lists and the queue, e.g. test items made while blocked)
 *   … --es op dump
 */
class ListsTestReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val g = context.graph
        when (intent.getStringExtra("op")) {
            "offline" -> g.lists.testOffline = intent.getBooleanExtra("on", true)
            "testids" -> Backups.testReminderIds = intent.getBooleanExtra("on", true)
            "reset" -> g.lists.resetForTest()
            "say" -> {
                val text = intent.getStringExtra("text") ?: return
                val pending = goAsync()
                CoroutineScope(SupervisorJob() + Dispatchers.Main).launch {
                    try {
                        Backups.testReminderIds = true
                        val now = System.currentTimeMillis()
                        g.store.addLocal(ChatMessage(UUID.randomUUID().toString(), ChatStore.LOCAL_ID, "user", text, now, source = Sources.PHONE_TEXT))
                        g.store.setCurrent(ChatStore.LOCAL_ID)
                        val r = g.offline.handle(text, "this PC", paired = true)
                        val reply = when (r) {
                            is OfflineResponse.Reply -> r.text
                            is OfflineResponse.Confirm -> "(confirm) ${r.title}"
                        }
                        g.store.addLocal(ChatMessage(UUID.randomUUID().toString(), ChatStore.LOCAL_ID, "assistant", reply, System.currentTimeMillis()))
                        Log.i(TAG, "say \"$text\" → $reply")
                    } finally {
                        pending.finish()
                    }
                }
            }
        }
        val s = g.lists.state.value
        Log.i(TAG, "offline=${g.lists.testOffline} loaded=${s.loaded} lists=${s.server.size} ops=${s.ops.size}")
        s.ops.forEach { Log.i(TAG, "op ${it.kind} list=${it.listId} item=${it.itemId} text=${it.text} done=${it.done}") }
        Backups.load(context).items.filter { it.create }.forEach { Log.i(TAG, "phone reminder ${it.key} \"${it.label}\" due=${it.dueAt}") }
    }

    private companion object {
        const val TAG = "ListsTest"
    }
}
