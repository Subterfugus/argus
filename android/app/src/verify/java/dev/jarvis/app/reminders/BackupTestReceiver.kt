package dev.jarvis.app.reminders

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import dev.jarvis.app.net.Repeat
import dev.jarvis.app.net.TimerKinds

/**
 * Verify builds only. Drives the reminder backup from adb with the PC treated as unreachable:
 *   am broadcast -n dev.jarvis.app/.reminders.BackupTestReceiver --es op add --es label Tea --ei inSec 20 [--es kind timer] [--es repeat daily]
 *   … --es op offline --ez on true|false     (pretend the PC can't be reached; ignore what it sends)
 *   … --es op soon --ei inSec 15             (move phone-only items, e.g. an offline snooze, to go off soon)
 *   … --es op notice --es key <runKey>       (as if core's notice for that run arrived)
 *   … --es op dump | clear
 * A test item behaves like a run mirrored from the PC (alarm at due + grace, PC asked first), but its id starts
 * with "phone-test" so nothing about it is ever sent to the PC.
 */
class BackupTestReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val now = System.currentTimeMillis()
        when (intent.getStringExtra("op")) {
            "add" -> {
                val id = "${Backups.TEST_PREFIX}-${(now % 100000)}"
                val due = now + intent.getIntExtra("inSec", 30) * 1000L - BackupPlan.GRACE_MS
                val repeat = intent.getStringExtra("repeat")?.let { Repeat(freq = it, time = "08:00") }
                val key = BackupPlan.runKey(id, due)
                Backups.update(context) {
                    it.copy(
                        items = it.items + BackupItem(
                            key = key, timerId = if (repeat != null) key else id, seriesId = id,
                            kind = intent.getStringExtra("kind") ?: TimerKinds.REMINDER,
                            label = intent.getStringExtra("label") ?: "Test reminder", dueAt = due, repeat = repeat,
                        ),
                    )
                }
                Log.i(TAG, "added $key (alarm in ${intent.getIntExtra("inSec", 30)} s)")
            }
            "offline" -> Backups.testOffline = intent.getBooleanExtra("on", true)
            "soon" -> Backups.update(context) { s ->
                s.copy(items = s.items.map { if (it.local) it.copy(dueAt = now + intent.getIntExtra("inSec", 15) * 1000L) else it })
            }
            "notice" -> {
                val key = intent.getStringExtra("key") ?: return
                var suppress = false
                Backups.update(context) { s -> BackupPlan.coreNotice(s, setOf(key)).also { suppress = it.suppress }.state }
                Log.i(TAG, "notice for $key: ${if (suppress) "dropped (already shown)" else "backup cancelled"}")
            }
            "clear" -> {
                Backups.update(context) { s ->
                    s.copy(
                        items = s.items.filterNot { it.seriesId.startsWith(Backups.TEST_PREFIX) || it.timerId.startsWith(Backups.TEST_PREFIX) },
                        shown = s.shown.filterNot { it.key.startsWith(Backups.TEST_PREFIX) },
                        acks = s.acks.filterNot { it.key.startsWith(Backups.TEST_PREFIX) },
                    )
                }
                Backups.testOffline = false
            }
        }
        val s = Backups.load(context)
        Log.i(TAG, "offline=${Backups.testOffline} exact=${Backups.canExact(context)} next=${BackupPlan.nextAlarm(s)} now=$now")
        s.items.forEach { Log.i(TAG, "item ${it.key} kind=${it.kind} label=${it.label} due=${it.dueAt} local=${it.local} sync=${it.syncFrom} alarm=${BackupPlan.alarmAt(it)}") }
        s.shown.forEach { Log.i(TAG, "shown ${it.key}") }
        s.acks.forEach { Log.i(TAG, "ack ${it.key}") }
    }

    private companion object {
        const val TAG = "BackupTest"
    }
}
