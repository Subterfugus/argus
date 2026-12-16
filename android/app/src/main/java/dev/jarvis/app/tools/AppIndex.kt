package dev.jarvis.app.tools

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import dev.jarvis.app.offline.Fuzzy

data class LaunchableApp(val label: String, val packageName: String)

/** Launcher apps, cached briefly. Requires the MAIN/LAUNCHER <queries> entry in the manifest. */
class AppIndex(private val ctx: Context) {
    @Volatile
    private var cache: List<LaunchableApp> = emptyList()

    @Volatile
    private var cachedAt = 0L

    fun apps(): List<LaunchableApp> {
        val now = System.currentTimeMillis()
        if (cache.isNotEmpty() && now - cachedAt < 5 * 60_000) return cache
        val pm = ctx.packageManager
        val main = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        cache = pm.queryIntentActivities(main, PackageManager.ResolveInfoFlags.of(0))
            .map { LaunchableApp(it.loadLabel(pm).toString(), it.activityInfo.packageName) }
            .filter { it.packageName != ctx.packageName }
            .distinctBy { it.packageName }
            .sortedBy { it.label.lowercase() }
        cachedAt = now
        return cache
    }

    /** Aliases people say that don't match the launcher label. */
    private val aliases = mapOf(
        "camera" to listOf("camera"),
        "settings" to listOf("settings"),
        "browser" to listOf("chrome", "internet", "samsung internet", "firefox"),
        "internet" to listOf("samsung internet", "chrome"),
        "texts" to listOf("messages"),
        "sms" to listOf("messages"),
        "email" to listOf("gmail", "email", "outlook"),
        "mail" to listOf("gmail", "email", "outlook"),
        "music" to listOf("spotify", "youtube music", "music"),
        "maps" to listOf("maps", "google maps", "waze"),
        "photos" to listOf("gallery", "photos", "google photos"),
        "pictures" to listOf("gallery", "photos"),
        "dialer" to listOf("phone"),
        "app store" to listOf("play store", "galaxy store"),
        "store" to listOf("play store", "galaxy store"),
        "clock" to listOf("clock"),
        "alarm" to listOf("clock"),
        "calculator" to listOf("calculator"),
        "files" to listOf("my files", "files"),
        "notes" to listOf("samsung notes", "keep notes", "notes"),
        "youtube" to listOf("youtube"),
        "whatsapp" to listOf("whatsapp"),
    )

    fun find(name: String): LaunchableApp? {
        val all = apps()
        Fuzzy.best(name, all, minScore = 0.7) { it.label }?.let { return it.first }
        aliases[Fuzzy.normalize(name)]?.forEach { alias ->
            all.firstOrNull { Fuzzy.normalize(it.label) == alias }?.let { return it }
        }
        return Fuzzy.best(name, all, minScore = 0.6) { it.label }?.first
    }
}
