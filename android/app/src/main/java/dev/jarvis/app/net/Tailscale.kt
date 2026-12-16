package dev.jarvis.app.net

import android.content.Context
import android.content.Intent

/** The Tailscale app, for "Tailscale is off on this phone". */
object Tailscale {
    const val PACKAGE = "com.tailscale.ipn"

    fun installed(ctx: Context): Boolean = runCatching { ctx.packageManager.getLaunchIntentForPackage(PACKAGE) != null }.getOrDefault(false)

    fun open(ctx: Context) {
        val intent = ctx.packageManager.getLaunchIntentForPackage(PACKAGE)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: return
        runCatching { ctx.startActivity(intent) }
    }
}
