package dev.jarvis.app.service

import android.Manifest
import android.app.ForegroundServiceStartNotAllowedException
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import dev.jarvis.app.graph
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.mapLatest
import android.text.format.DateFormat
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.ConnStatus

/**
 * Persistent connection to the PC so the brain can run phone tools and push notifications
 * while Argus is in the background. Type specialUse (dataSync is capped at 6h/day on
 * Android 15+). User-toggleable in Settings; on by default.
 */
class ConnectionService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    override fun onBind(intent: Intent?): IBinder? = null

    @OptIn(ExperimentalCoroutinesApi::class)
    override fun onCreate() {
        super.onCreate()
        val g = graph
        if (!promote()) {
            stopSelf()
            return
        }
        instance = this
        _running.value = true
        val nm = getSystemService(NotificationManager::class.java)
        scope.launch {
            // Redraw only when the line actually changes, and let a drop that's back within seconds pass unseen.
            g.client.state
                .mapLatest { st ->
                    if (st !is ConnState.Connected) delay(NOTIFICATION_SETTLE_MS)
                    ConnStatus.notification(st, System.currentTimeMillis(), DateFormat.is24HourFormat(this@ConnectionService))
                }
                .distinctUntilChanged()
                .collect { text -> nm.notify(Notifications.ID_CONNECTION, Notifications.connection(this@ConnectionService, text)) }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    /**
     * (Re)enter the foreground. Adds the location type when location is granted, so the PC can ask for
     * the phone's location while Argus is in the background. Android only allows that type while the
     * app is visible (or right after), so a start from boot falls back to specialUse and [upgrade] adds
     * location the next time the app opens.
     */
    private fun promote(): Boolean {
        val n = Notifications.connection(this, graph.client.state.value)
        val located = hasLocation(this)
        if (located) {
            val ok = runCatching {
                startForeground(Notifications.ID_CONNECTION, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            }.onFailure { Log.i(TAG, "location type not allowed now: ${it.message}") }.isSuccess
            if (ok) {
                withLocation = true
                return true
            }
        }
        return runCatching {
            startForeground(Notifications.ID_CONNECTION, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            withLocation = false
        }.onFailure { Log.w(TAG, "startForeground refused", it) }.isSuccess
    }

    private var withLocation = false

    override fun onDestroy() {
        if (instance === this) instance = null
        _running.value = false
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "ConnectionService"
        private const val NOTIFICATION_SETTLE_MS = 3_000L
        private const val ACTION_STOP = "dev.jarvis.app.action.STOP_CONNECTION"
        private val _running = MutableStateFlow(false)
        private var instance: ConnectionService? = null

        private fun hasLocation(ctx: Context) =
            ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
                ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

        /** Call while the app is visible: adds the location type if it was missing (boot start, new grant). */
        fun upgrade(ctx: Context) {
            val s = instance ?: return
            if (!s.withLocation && hasLocation(ctx)) s.promote()
        }
        val running: StateFlow<Boolean> = _running.asStateFlow()

        /** Start or stop to match preferences and pairing. Safe to call from anywhere. */
        fun sync(ctx: Context) {
            val g = ctx.graph
            val want = g.prefs.prefs.value.persistentConnection && g.secure.pairing.value != null
            if (want && !_running.value) {
                try {
                    ctx.startForegroundService(Intent(ctx, ConnectionService::class.java))
                } catch (e: ForegroundServiceStartNotAllowedException) {
                    Log.i(TAG, "Can't start from background now; will retry when visible")
                } catch (e: IllegalStateException) {
                    Log.i(TAG, "Service start not allowed: ${e.message}")
                }
            } else if (!want && _running.value) {
                ctx.startService(Intent(ctx, ConnectionService::class.java).setAction(ACTION_STOP))
            }
        }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_LOCKED_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                // Alarms don't survive a reboot: set the reminder backup again from its saved copy.
                dev.jarvis.app.reminders.Backups.reschedule(context)
                dev.jarvis.app.places.Places.reschedule(context)
                ConnectionService.sync(context)
            }
        }
    }
}
