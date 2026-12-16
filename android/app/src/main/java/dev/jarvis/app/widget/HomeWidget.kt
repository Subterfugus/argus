package dev.jarvis.app.widget

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.AlarmClock
import android.util.Log
import android.widget.RemoteViews
import dev.jarvis.app.AssistActivity
import dev.jarvis.app.MainActivity
import dev.jarvis.app.R
import dev.jarvis.app.graph
import dev.jarvis.app.reminders.Backups

/**
 * The home-screen widget: the next reminder, event or alarm (from what the phone already keeps offline: the
 * reminder backups, the calendar cache and the system's next alarm clock), a + that adds to a list, and the mic.
 * Redrawn when those change ([changed]), just after the shown item passes, at midnight, and every 30 min.
 */
class HomeWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) = draw(context, manager, ids)

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        when (intent.action) {
            ACTION_REFRESH, AlarmManager.ACTION_NEXT_ALARM_CLOCK_CHANGED, Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED -> changed(context)
        }
    }

    override fun onDisabled(context: Context) {
        context.getSystemService(AlarmManager::class.java).cancel(refreshIntent(context))
    }

    companion object {
        private const val TAG = "HomeWidget"
        const val ACTION_REFRESH = "dev.jarvis.app.action.WIDGET_REFRESH"

        /** Redraw every placed widget (cheap; nothing happens when none is placed). */
        fun changed(ctx: Context) {
            val app = ctx.applicationContext
            val manager = AppWidgetManager.getInstance(app) ?: return
            val ids = runCatching { manager.getAppWidgetIds(ComponentName(app, HomeWidget::class.java)) }.getOrNull() ?: return
            if (ids.isEmpty()) return
            draw(app, manager, ids)
        }

        private fun draw(ctx: Context, manager: AppWidgetManager, ids: IntArray) {
            val now = System.currentTimeMillis()
            val next = runCatching {
                val info = ctx.getSystemService(AlarmManager::class.java).nextAlarmClock
                val alarm = WidgetPlan.clockAlarm(info?.triggerTime, info?.showIntent?.creatorPackage, clockApps(ctx))
                WidgetPlan.next(Backups.load(ctx).items, ctx.graph.calendar.events.value, alarm, now)
            }.onFailure { Log.w(TAG, "widget data: ${it.message}") }.getOrNull()
            val views = RemoteViews(ctx.packageName, R.layout.widget_home)
            if (next != null) {
                views.setTextViewText(R.id.widget_caption, WidgetPlan.caption(next, now))
                views.setTextViewText(R.id.widget_title, next.title)
            } else {
                views.setTextViewText(R.id.widget_caption, "Argus")
                views.setTextViewText(R.id.widget_title, ctx.getString(R.string.widget_nothing))
            }
            views.setOnClickPendingIntent(R.id.widget_next, activity(ctx, 0, Intent(ctx, MainActivity::class.java).setAction(if (next?.kind == WidgetPlan.Kind.EVENT) MainActivity.ACTION_OPEN_CALENDAR else Intent.ACTION_MAIN)))
            views.setOnClickPendingIntent(R.id.widget_mic, activity(ctx, 1, Intent(ctx, AssistActivity::class.java).setAction(AssistActivity.ACTION_LISTEN)))
            views.setOnClickPendingIntent(R.id.widget_add, activity(ctx, 2, Intent(ctx, ListAddActivity::class.java)))
            runCatching { manager.updateAppWidget(ids, views) }.onFailure { Log.w(TAG, "widget update: ${it.message}") }
            scheduleRefresh(ctx, WidgetPlan.refreshAt(next, now))
        }

        /** Apps that take alarm intents (the manifest's queries make them visible). */
        private fun clockApps(ctx: Context): Set<String> = runCatching {
            listOf(AlarmClock.ACTION_SET_ALARM, AlarmClock.ACTION_SHOW_ALARMS, AlarmClock.ACTION_DISMISS_ALARM)
                .flatMap { ctx.packageManager.queryIntentActivities(Intent(it), 0) }
                .mapTo(HashSet()) { it.activityInfo.packageName }
        }.getOrDefault(emptySet())

        private fun activity(ctx: Context, code: Int, intent: Intent): PendingIntent = PendingIntent.getActivity(
            ctx, 0x5100 + code, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        private fun refreshIntent(ctx: Context): PendingIntent = PendingIntent.getBroadcast(
            ctx, 0x5110, Intent(ctx, HomeWidget::class.java).setAction(ACTION_REFRESH),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        /** An inexact, non-waking alarm: the text only has to be right when someone looks at the screen. */
        private fun scheduleRefresh(ctx: Context, at: Long) {
            runCatching { ctx.getSystemService(AlarmManager::class.java).set(AlarmManager.RTC, at, refreshIntent(ctx)) }
        }
    }
}
