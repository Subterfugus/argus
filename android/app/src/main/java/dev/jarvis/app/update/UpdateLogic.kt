package dev.jarvis.app.update

import android.content.pm.PackageInstaller
import dev.jarvis.app.net.DeviceUpdate
import java.io.InputStream
import java.security.MessageDigest

/** Where an offered update is: what the home card shows. */
sealed interface UpdatePhase {
    /** Offered; waiting for the user to tap Update. */
    data object Ready : UpdatePhase

    /** "Install unknown apps" is off for Argus; the user was sent to Settings. */
    data object NeedsPermission : UpdatePhase

    data class Downloading(val percent: Int) : UpdatePhase

    /** Handed to the system installer (including its confirmation dialog). */
    data object Installing : UpdatePhase

    data class Failed(val message: String) : UpdatePhase
}

val UpdatePhase.busy: Boolean get() = this is UpdatePhase.Downloading || this is UpdatePhase.Installing

/** The update the PC offers and where we are with it. */
data class UpdateOffer(val update: DeviceUpdate, val phase: UpdatePhase = UpdatePhase.Ready)

/** Text and controls for the home card. */
data class UpdateCard(
    val title: String,
    val body: String,
    /** "Update" / "Try again"; null while working. */
    val action: String?,
    val showNotNow: Boolean,
    /** 0..1 while downloading. */
    val progress: Float?,
    val working: Boolean,
    val isError: Boolean,
)

enum class Verify { OK, WRONG_SIZE, WRONG_HASH }

/** Pure rules for updating the phone from the paired main PC. */
object UpdateLogic {
    const val CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L

    /** "1.3.3" → [1, 3, 3]; build suffixes ("-debug", "+abc", " beta") are ignored. */
    fun versionParts(v: String): List<Int> =
        v.trim().removePrefix("v").takeWhile { it.isDigit() || it == '.' }
            .split('.').filter { it.isNotEmpty() }.map { it.toIntOrNull() ?: 0 }

    /** True when [a] is a strictly newer version than [b]. */
    fun isNewer(a: String, b: String): Boolean {
        val x = versionParts(a)
        val y = versionParts(b)
        for (i in 0 until maxOf(x.size, y.size)) {
            val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }
            if (d != 0) return d > 0
        }
        return false
    }

    /** A dismissed version stays hidden; a newer one shows again. */
    fun dismissedHides(version: String, dismissed: String?): Boolean =
        dismissed != null && !isNewer(version, dismissed)

    /**
     * The card to show, or null. Hidden once the phone is on that version, and when the user said
     * "Not now" to this version (unless they had already started it).
     */
    fun visible(offer: UpdateOffer?, installed: String, dismissed: String?): UpdateOffer? {
        offer ?: return null
        if (!isNewer(offer.update.version, installed)) return null
        if (!offer.phase.busy && dismissedHides(offer.update.version, dismissed)) return null
        return offer
    }

    /**
     * Folds an update.check answer into the current offer. Work in progress is never interrupted;
     * "nothing to update" clears the card; the same version just takes the fresh download ticket.
     */
    fun onCheck(current: UpdateOffer?, fresh: DeviceUpdate?): UpdateOffer? = when {
        current != null && current.phase.busy -> current
        fresh == null -> null
        current != null && current.update.version == fresh.version -> current.copy(update = fresh)
        else -> UpdateOffer(fresh)
    }

    fun percent(read: Long, total: Long): Int =
        if (total <= 0) 0 else ((read * 100) / total).toInt().coerceIn(0, 100)

    fun verify(bytes: Long, sha256Hex: String, expected: DeviceUpdate): Verify = when {
        bytes != expected.size -> Verify.WRONG_SIZE
        !sha256Hex.equals(expected.sha256.trim(), ignoreCase = true) -> Verify.WRONG_HASH
        else -> Verify.OK
    }

    fun hex(digest: ByteArray): String = digest.joinToString("") { "%02x".format(it) }

    fun sha256(input: InputStream): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
        }
        return hex(md.digest())
    }

    /** HTTP statuses that mean the one-time ticket is used up or expired: ask the PC for a fresh one. */
    fun ticketExpired(code: Int): Boolean = code == 404 || code == 410

    fun downloadError(from: String): String =
        "Couldn't download the update. Make sure you're connected to ${pcName(from)} and try again."

    fun mismatchError(from: String): String = "The download didn't match what ${pcName(from)} sent. Try again."

    const val PERMISSION_TEXT = "Allow Argus to install updates, then tap Update again."

    /** PackageInstaller failure → a plain sentence. */
    fun installError(status: Int, message: String?): String {
        val detail = message?.trim()?.trimEnd('.')?.takeIf { it.isNotBlank() }
        return when (status) {
            PackageInstaller.STATUS_FAILURE_ABORTED -> "The update was cancelled."
            PackageInstaller.STATUS_FAILURE_STORAGE -> "There isn't enough space to install the update."
            PackageInstaller.STATUS_FAILURE_CONFLICT ->
                "Couldn't install the update because it's signed differently from the Argus on this phone."
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "This update doesn't work on this phone."
            PackageInstaller.STATUS_FAILURE_BLOCKED -> "Your phone blocked the update."
            else -> if (detail != null) "Couldn't install the update: $detail." else "Couldn't install the update."
        }
    }

    fun card(offer: UpdateOffer): UpdateCard {
        val u = offer.update
        val title = "Argus ${u.version} is ready"
        return when (val p = offer.phase) {
            UpdatePhase.Ready -> UpdateCard(title, "Update from ${pcName(u.from)}.", "Update", showNotNow = true, progress = null, working = false, isError = false)
            UpdatePhase.NeedsPermission -> UpdateCard(title, PERMISSION_TEXT, "Update", showNotNow = true, progress = null, working = false, isError = false)
            is UpdatePhase.Downloading -> UpdateCard(title, "Downloading… ${p.percent}%", null, showNotNow = false, progress = p.percent / 100f, working = true, isError = false)
            UpdatePhase.Installing -> UpdateCard(title, "Installing…", null, showNotNow = false, progress = null, working = true, isError = false)
            is UpdatePhase.Failed -> UpdateCard(title, p.message, "Try again", showNotNow = true, progress = null, working = false, isError = true)
        }
    }

    private fun pcName(from: String) = from.trim().ifBlank { "your PC" }
}
