package dev.jarvis.app.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import dev.jarvis.app.assistant.ChatStore
import dev.jarvis.app.assistant.HeldMessage
import dev.jarvis.app.assistant.HeldState
import dev.jarvis.app.assistant.OutboxRules
import dev.jarvis.app.assistant.SendOutcome
import dev.jarvis.app.graph
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConfirmRequest
import dev.jarvis.app.net.EventMsg
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.Sources
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.tools.AppVisibility
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Verify builds only. Drives reply/approval notifications and the outbox from adb without the PC:
 *   am broadcast -n dev.jarvis.app/.service.NoticeTestReceiver --es op reply [--es chat phone-test-chat] [--es ask "…"] [--es text "…"]
 *   … --es op pc-reply                      (a reply to a turn started on the PC: must not notify)
 *   … --es op confirm [--ez own true] [--es title …] [--es detail …] [--ei expiresSec 120]
 *   … --es op resolve --es id <confirmId>   (answered on another device)
 *   … --es op notif-reply --es chat <id> --es text "…"   (as if typed into the notification's Reply)
 *   … --es op fake-pc --ez on true|false    (held messages go to a fake PC that answers after 3 s)
 *   … --es op hold --es text "…" [--es thread <id>]      (as if "Send when PC is back" was tapped)
 *   … --es op age --ei hours 25             (make held messages that old, then expire)
 *   … --es op flush | dump | clear
 * Every fake id starts with "phone-test", so nothing about them is sent to the PC.
 */
class NoticeTestReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val g = context.graph
        val now = System.currentTimeMillis()
        val n = now % 100_000
        val chat = intent.getStringExtra("chat") ?: TEST_CHAT
        when (intent.getStringExtra("op")) {
            "reply", "pc-reply" -> {
                val turn = "${ChatStore.TEST_PREFIX}-turn-$n"
                val msgId = "m_test_$n"
                if (intent.getStringExtra("op") == "reply") {
                    g.assistant.ownTurns.started(turn, now, intent.getStringExtra("ask") ?: "What's on my calendar tomorrow?")
                    g.assistant.ownTurns.accepted(turn, chat, msgId, now)
                }
                val text = intent.getStringExtra("text")
                    ?: "Tomorrow you have **two things**:\n\n- 10:00 dentist on Elm Street\n- 18:30 dinner with Sam\n\nNothing else is booked."
                done(g.store, ChatMessage(msgId, chat, "assistant", text, now))
            }
            "confirm" -> {
                val id = "${ChatStore.TEST_PREFIX}-confirm-$n"
                val own = intent.getBooleanExtra("own", false)
                if (own) g.assistant.ownTurns.accepted("${ChatStore.TEST_PREFIX}-turn-$n", chat, "m_test_pending_$n", now)
                val c = ConfirmRequest(
                    confirmId = id, conversationId = chat, toolName = intent.getStringExtra("tool") ?: "files_delete",
                    title = intent.getStringExtra("title") ?: "Delete 3 files in Downloads?",
                    detail = intent.getStringExtra("detail") ?: "report-old.pdf, notes.txt, scan-02.png",
                    risk = "risky", expiresAt = now + intent.getIntExtra("expiresSec", 120) * 1000L,
                )
                g.store.inject(EventMsg(ev = Events.CONFIRM_REQUEST, data = WireJson.encodeToJsonElement(ConfirmRequest.serializer(), c)))
                Log.i(TAG, "confirm $id own=$own")
            }
            "resolve" -> {
                val id = intent.getStringExtra("id") ?: return
                g.store.inject(EventMsg(ev = Events.CONFIRM_RESOLVED, data = buildJsonObject { put("confirmId", id); put("approved", false) }))
            }
            "notif-reply" -> g.notices.replyFromNotification(chat, intent.getStringExtra("text") ?: return)
            "fake-pc" -> {
                if (!intent.getBooleanExtra("on", true)) {
                    g.assistant.heldSender = null
                } else {
                    g.assistant.heldSender = { m, files ->
                        delay(400)
                        val conv = m.conversationId ?: "${ChatStore.TEST_PREFIX}-new-${m.id.take(6)}"
                        val msgId = "m_test_${m.id.take(8)}"
                        Log.i(TAG, "fake PC got ${m.id} \"${m.text}\" files=${files.size} → $conv")
                        g.assistant.ownTurns.started(m.id, System.currentTimeMillis(), m.text, fromOutbox = true)
                        g.assistant.ownTurns.accepted(m.id, conv, msgId, System.currentTimeMillis())
                        scope.launch {
                            delay(3_000)
                            done(g.store, ChatMessage(msgId, conv, "assistant", "Done: \"${m.text}\" (fake PC reply)", System.currentTimeMillis()))
                        }
                        SendOutcome.Accepted(conv, msgId)
                    }
                }
            }
            "hold" -> {
                val thread = intent.getStringExtra("thread") ?: ChatStore.LOCAL_ID
                val m = HeldMessage(
                    id = "${ChatStore.TEST_PREFIX}-held-$n", localMessageId = "phone-held-$n", threadId = thread,
                    conversationId = thread.takeIf { it != ChatStore.LOCAL_ID }, text = intent.getStringExtra("text") ?: "Test held message",
                    source = Sources.PHONE_TEXT, createdAt = now,
                )
                g.outbox.hold(m)
                g.store.addLocal(ChatMessage(m.localMessageId, thread, "user", m.text, now, source = m.source))
            }
            "age" -> {
                val ms = intent.getIntExtra("hours", 25) * 3_600_000L
                g.outbox.update { s -> s.copy(items = s.items.map { if (it.state == HeldState.HELD) it.copy(createdAt = it.createdAt - ms) else it }) }
                g.outbox.expire()
            }
            "flush" -> if (g.assistant.heldSender != null) g.assistant.flushOutbox() else Log.w(TAG, "flush refused: fake PC is off")
            "clear" -> {
                g.outbox.update { it.copy(items = emptyList()) }
                g.assistant.heldSender = null
            }
        }
        Log.i(TAG, "foreground=${AppVisibility.foreground} fakePc=${g.assistant.heldSender != null} inFlight=${g.assistant.turnsInFlight.value}")
        g.outbox.state.value.items.forEach { Log.i(TAG, "held ${it.id} state=${it.state} thread=${it.threadId} \"${it.text}\" · ${OutboxRules.caption(it, null)}") }
    }

    private fun done(store: ChatStore, m: ChatMessage) {
        store.inject(EventMsg(ev = Events.MESSAGE_DONE, data = WireJson.encodeToJsonElement(ChatMessage.serializer(), m)))
    }

    private companion object {
        const val TAG = "NoticeTest"
        const val TEST_CHAT = "phone-test-chat"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    }
}
