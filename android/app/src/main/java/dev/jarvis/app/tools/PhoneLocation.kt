package dev.jarvis.app.tools

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Address
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.CancellationSignal
import android.os.SystemClock
import java.util.Locale
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Which location permission Argus holds: precise (FINE), approximate only (COARSE) or none. */
enum class LocationAccess { PRECISE, APPROXIMATE, OFF }

/**
 * `phone_location`: a fresh fix (GPS + fused in parallel at high accuracy when precise location is
 * granted), falling back to the last known fix, plus a reverse-geocoded address.
 */
object PhoneLocation {
    private const val FIX_TIMEOUT_MS = 15_000L
    /** Once some fix is in, wait at most this much longer for a better one. */
    private const val IMPROVE_MS = 5_000L
    private const val GOOD_ENOUGH_M = 20f

    const val HOW_TO_PRECISE =
        "To enable precise location: open Argus on the phone → Settings → Permissions → Location → tap “Make precise” and pick “Precise”, " +
            "or in Android Settings → Apps → Argus → Permissions → Location turn on “Use precise location”."

    fun access(ctx: Context): LocationAccess = when {
        ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED -> LocationAccess.PRECISE
        ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED -> LocationAccess.APPROXIMATE
        else -> LocationAccess.OFF
    }

    @SuppressLint("MissingPermission")
    suspend fun locate(ctx: Context): ToolOutcome {
        val access = access(ctx)
        if (access == LocationAccess.OFF) {
            return ToolOutcome(false, "Location permission isn't granted to Argus on the phone. $HOW_TO_PRECISE")
        }
        val precise = access == LocationAccess.PRECISE
        val lm = ctx.getSystemService(LocationManager::class.java)
        if (!lm.isLocationEnabled) return ToolOutcome(false, "Location is turned off on the phone (Quick Settings → Location).")

        val enabled = runCatching { lm.getProviders(true) }.getOrDefault(emptyList())
        val wanted = if (precise) {
            listOf(LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        } else {
            listOf(LocationManager.FUSED_PROVIDER, LocationManager.NETWORK_PROVIDER)
        }
        val providers = wanted.filter { it in enabled }

        val fresh = if (providers.isEmpty()) null else bestCurrentFix(ctx, lm, providers, precise)
        val loc = fresh ?: lastKnown(lm, enabled)
            ?: return ToolOutcome(
                false,
                "Couldn't get a location fix right now." +
                    if (!AppVisibility.foreground) " Android may only give Argus location while the app is open on the phone." else "",
            )

        val accuracy = if (loc.hasAccuracy()) loc.accuracy.toInt() else null
        val ageS = ((SystemClock.elapsedRealtimeNanos() - loc.elapsedRealtimeNanos) / 1_000_000_000L).coerceAtLeast(0)
        val address = reverseGeocode(ctx, loc, streetLevel = precise && (accuracy == null || accuracy <= 150))

        val lat = "%.6f".format(Locale.US, loc.latitude)
        val lon = "%.6f".format(Locale.US, loc.longitude)
        val lines = mutableListOf<String>()
        lines += when {
            address != null && precise -> "The phone is at $address."
            address != null -> "The phone is near $address."
            else -> "The phone is at $lat, $lon."
        }
        lines += "Coordinates: $lat, $lon" +
            (accuracy?.let { " (accuracy ±$it m" } ?: " (accuracy unknown") +
            ", provider ${loc.provider ?: "unknown"}, fix ${formatAge(ageS)}${if (fresh == null) ", last known" else ""})."
        lines += "Map: https://maps.google.com/?q=$lat,$lon"
        if (!precise) {
            lines += "Note: Argus only has APPROXIMATE location permission on this phone, so Android blurs this to roughly 1–3 km. $HOW_TO_PRECISE"
        }
        return ToolOutcome(true, lines.joinToString("\n"))
    }

    /**
     * One fix for code that runs with no one looking (place reminders, the parking spot). [highAccuracy] = GPS +
     * fused in parallel, keeping the best within a few seconds (parking); otherwise one balanced-power fused or
     * network fix (wifi/cell, no GPS), the cheap kind a geofence check needs. Falls back to the last known fix
     * if it's younger than [maxAgeMs]. Null without permission, with location off, or with no fix.
     */
    @SuppressLint("MissingPermission")
    internal suspend fun fixFor(ctx: Context, highAccuracy: Boolean, maxAgeMs: Long = 10 * 60_000L): Location? {
        if (access(ctx) == LocationAccess.OFF) return null
        val lm = ctx.getSystemService(LocationManager::class.java) ?: return null
        if (!lm.isLocationEnabled) return null
        val enabled = runCatching { lm.getProviders(true) }.getOrDefault(emptyList())
        val fresh = if (highAccuracy) {
            val ps = listOf(LocationManager.FUSED_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).filter { it in enabled }
            if (ps.isEmpty()) null else bestCurrentFix(ctx, lm, ps, precise = access(ctx) == LocationAccess.PRECISE)
        } else {
            val p = listOf(LocationManager.FUSED_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER).firstOrNull { it in enabled }
            p?.let { currentFix(ctx, lm, it, LocationRequest.QUALITY_BALANCED_POWER_ACCURACY) }
        }
        if (fresh != null) return fresh
        val last = lastKnown(lm, enabled) ?: return null
        val ageMs = (SystemClock.elapsedRealtimeNanos() - last.elapsedRealtimeNanos) / 1_000_000L
        return last.takeIf { ageMs <= maxAgeMs }
    }

    /** Street address of a fix (null offline or when the phone has no geocoder). */
    internal suspend fun addressOf(ctx: Context, loc: Location): String? = runCatching { reverseGeocode(ctx, loc, streetLevel = true) }.getOrNull()

    /** Wall-clock time of a fix (Location.time can be off on some providers; elapsed realtime can't). */
    fun fixTime(loc: Location): Long =
        System.currentTimeMillis() - ((SystemClock.elapsedRealtimeNanos() - loc.elapsedRealtimeNanos) / 1_000_000L).coerceAtLeast(0)

    private fun formatAge(s: Long) = when {
        s < 2 -> "just now"
        s < 120 -> "$s s old"
        s < 7200 -> "${s / 60} min old"
        else -> "${s / 3600} h old"
    }

    /** Requests a fix from every provider in parallel and keeps the most accurate one. */
    private suspend fun bestCurrentFix(ctx: Context, lm: LocationManager, providers: List<String>, precise: Boolean): Location? = coroutineScope {
        val fixes = Channel<Location>(Channel.UNLIMITED)
        val quality = if (precise) LocationRequest.QUALITY_HIGH_ACCURACY else LocationRequest.QUALITY_BALANCED_POWER_ACCURACY
        val jobs = providers.map { p -> launch { currentFix(ctx, lm, p, quality)?.let { fixes.trySend(it) } } }
        val closer = launch { jobs.joinAll(); fixes.close() }

        val start = SystemClock.elapsedRealtime()
        var deadline = start + FIX_TIMEOUT_MS
        var best: Location? = null
        while (true) {
            val left = deadline - SystemClock.elapsedRealtime()
            if (left <= 0) break
            val next = withTimeoutOrNull(left) { fixes.receiveCatching().getOrNull() } ?: break
            val top = best?.let { if (better(next, it)) next else it } ?: next
            best = top
            if (top.hasAccuracy() && top.accuracy <= GOOD_ENOUGH_M) break
            if (!precise) break // coarse fixes are all blurred anyway; take the first
            deadline = minOf(deadline, SystemClock.elapsedRealtime() + IMPROVE_MS)
        }
        jobs.forEach { it.cancel() }
        closer.cancel()
        best
    }

    private fun better(a: Location, b: Location): Boolean = when {
        a.hasAccuracy() && !b.hasAccuracy() -> true
        !a.hasAccuracy() -> false
        else -> a.accuracy < b.accuracy
    }

    @SuppressLint("MissingPermission")
    private suspend fun currentFix(ctx: Context, lm: LocationManager, provider: String, quality: Int): Location? =
        withTimeoutOrNull(FIX_TIMEOUT_MS) {
            suspendCancellableCoroutine { cont ->
                val signal = CancellationSignal()
                cont.invokeOnCancellation { runCatching { signal.cancel() } }
                runCatching {
                    val req = LocationRequest.Builder(0L)
                        .setQuality(quality)
                        .setDurationMillis(FIX_TIMEOUT_MS)
                        .build()
                    lm.getCurrentLocation(provider, req, signal, ctx.mainExecutor) { if (cont.isActive) cont.resume(it) }
                }.onFailure { if (cont.isActive) cont.resume(null) }
            }
        }

    @SuppressLint("MissingPermission")
    private fun lastKnown(lm: LocationManager, providers: List<String>): Location? =
        providers.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            // Prefer recent fixes (within 2 min of the newest), then the most accurate of those.
            .let { all ->
                val newest = all.maxOfOrNull { it.elapsedRealtimeNanos } ?: return null
                all.filter { newest - it.elapsedRealtimeNanos < 120_000_000_000L }.minByOrNull { if (it.hasAccuracy()) it.accuracy else Float.MAX_VALUE }
            }

    private suspend fun reverseGeocode(ctx: Context, loc: Location, streetLevel: Boolean): String? {
        if (!Geocoder.isPresent()) return null
        val geocoder = Geocoder(ctx, Locale.getDefault())
        val address: Address = withTimeoutOrNull<Address?>(5_000) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                suspendCancellableCoroutine { cont ->
                    runCatching {
                        geocoder.getFromLocation(loc.latitude, loc.longitude, 1, object : Geocoder.GeocodeListener {
                            override fun onGeocode(addresses: MutableList<Address>) {
                                if (cont.isActive) cont.resume(addresses.firstOrNull())
                            }

                            override fun onError(errorMessage: String?) {
                                if (cont.isActive) cont.resume(null)
                            }
                        })
                    }.onFailure { if (cont.isActive) cont.resume(null) }
                }
            } else {
                withContext(Dispatchers.IO) {
                    @Suppress("DEPRECATION")
                    runCatching { geocoder.getFromLocation(loc.latitude, loc.longitude, 1)?.firstOrNull() }.getOrNull()
                }
            }
        } ?: return null
        if (streetLevel) {
            address.getAddressLine(0)?.takeIf { it.isNotBlank() }?.let { return it }
            val street = listOfNotNull(address.subThoroughfare, address.thoroughfare).joinToString(" ").ifBlank { null }
            return listOfNotNull(street, address.locality ?: address.subAdminArea, address.adminArea, address.countryName)
                .distinct().joinToString(", ").ifBlank { null }
        }
        return listOfNotNull(address.subLocality, address.locality ?: address.subAdminArea, address.adminArea, address.countryName)
            .distinct().joinToString(", ").ifBlank { null }
    }
}
