package dev.jarvis.app.assist

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import dev.jarvis.app.AssistActivity
import dev.jarvis.app.graph

/** Quick Settings tile: "Ask Argus" opens the overlay and starts listening. */
class AskJarvisTileService : TileService() {
    override fun onTileAdded() {
        markAdded(true)
    }

    override fun onTileRemoved() {
        markAdded(false)
    }

    private fun markAdded(added: Boolean) {
        val prefs = applicationContext.graph.prefs
        if (prefs.prefs.value.tileAdded != added) prefs.update { it.copy(tileAdded = added) }
    }

    override fun onStartListening() {
        markAdded(true) // only called for a tile that's in the panel
        qsTile?.apply {
            state = Tile.STATE_INACTIVE
            label = "Ask Argus"
            if (Build.VERSION.SDK_INT >= 29) subtitle = "Tap to talk"
            updateTile()
        }
    }

    @SuppressLint("StartActivityAndCollapseDeprecated")
    override fun onClick() {
        val intent = Intent(this, AssistActivity::class.java)
            .setAction(AssistActivity.ACTION_LISTEN)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(
                PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
            )
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }
}
