package dev.jarvis.app.places

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.text.format.DateFormat
import dev.jarvis.app.MainActivity
import java.util.Date
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Quick Settings tile "Parked here": one tap saves the spot. With "Allow all the time" location it saves right there
 * (the tile shows "Saving…", then the time); without it Android gives no location to a tile, so it opens the app,
 * which saves it in the foreground.
 */
class ParkingTileService : TileService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var saving = false

    override fun onStartListening() = show(null)

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun show(status: String?) {
        val spot = ParkingPlan.current(Parking.load(this))
        qsTile?.apply {
            label = "Parked here"
            state = if (spot != null) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
            if (Build.VERSION.SDK_INT >= 29) {
                subtitle = status ?: spot?.let { "Saved ${DateFormat.getTimeFormat(this@ParkingTileService).format(Date(it.at))}" } ?: "Tap to save"
            }
            updateTile()
        }
    }

    @SuppressLint("StartActivityAndCollapseDeprecated")
    override fun onClick() {
        if (saving) return
        if (Places.access(this).background) {
            saving = true
            show("Saving…")
            scope.launch {
                val ok = runCatching { Parking.saveHere(this@ParkingTileService) }.isSuccess
                saving = false
                show(if (ok) null else "No location fix")
                if (ok) Places.launch { Parking.sync(applicationContext) }
            }
            return
        }
        val intent = Intent(this, MainActivity::class.java).setAction(MainActivity.ACTION_SAVE_PARKING).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 2, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }
}
