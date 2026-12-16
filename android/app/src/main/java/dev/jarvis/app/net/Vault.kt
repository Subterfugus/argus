package dev.jarvis.app.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/*
 * ADDITIVE (1.15): Proton Pass sign-ins, mirrored from protocol/src/index.ts (VaultSettings, VaultStatus,
 * VaultSignIn). Argus on the PC fills sign-ins from the owner's "Argus" vault into its own Chrome; nothing here
 * ever holds a secret. The phone only shows the setup (Settings → Passwords) and may lock Proton Pass.
 */

/** Settings.vault: what the PC's Settings → Passwords holds. */
@Serializable
data class VaultSettings(
    val vaultName: String = "Argus",
    val alwaysOk: List<VaultAlwaysOk> = emptyList(),
    /** Hours without an Argus sign-in before Proton Pass is signed out on the PC; 0 = never. */
    val autoLockHours: Double = 0.0,
)

/** One site that signs in without asking; [account] = only that account. */
@Serializable
data class VaultAlwaysOk(val site: String = "", val account: String? = null)

@Serializable
data class VaultAccount(val title: String = "", val username: String = "")

@Serializable
data class VaultSiteLogins(val site: String = "", val accounts: List<VaultAccount> = emptyList())

/** vault.status / vault.lock. [state] is kept as a String so a newer core's state never breaks the phone. */
@Serializable
data class VaultStatus(
    val state: String = "",
    val message: String = "",
    val vaultName: String = "Argus",
    val version: String? = null,
    val account: String? = null,
    val sessionLock: Boolean? = null,
    val logins: Int? = null,
    val sites: List<VaultSiteLogins>? = null,
    val console: String? = null,
    val checkedAt: Long = 0,
)

/** One sign-in Argus filled, or tried to (vault.recent). */
@Serializable
data class VaultSignIn(
    val id: String = "",
    val at: Long = 0,
    val site: String = "",
    val account: String = "",
    val title: String = "",
    val outcome: String = "",
    val approvedBy: String = "",
    val detail: String = "",
    val conversationId: String? = null,
)

object Vault {
    const val READY = "ready"

    fun parseStatus(el: JsonElement?): VaultStatus? =
        (el as? JsonObject)?.let { runCatching { WireJson.decodeFromJsonElement(VaultStatus.serializer(), it) }.getOrNull() }

    /** One bad entry is skipped, not the whole list. */
    fun parseRecent(el: JsonElement?): List<VaultSignIn> =
        (el as? JsonArray).orEmpty().mapNotNull { item ->
            (item as? JsonObject)?.let { runCatching { WireJson.decodeFromJsonElement(VaultSignIn.serializer(), it) }.getOrNull() }
        }.filter { it.site.isNotBlank() }

    /** An older core (before 1.15) answers vault.* with "Unknown method: vault.status". */
    fun isUnknownMethod(e: Throwable): Boolean =
        e is RpcException && e.message.orEmpty().startsWith("Unknown method", ignoreCase = true)

    /** The status as one word, for the right of the row. */
    fun stateWord(state: String): String = when (state) {
        READY -> "Ready"
        "not-installed" -> "Not installed"
        "signed-out" -> "Signed out"
        "locked" -> "Locked"
        "keyring" -> "Needs sign-in"
        "vault-missing" -> "No vault"
        "unavailable" -> "On the main PC"
        "error" -> "Error"
        else -> state.replace('-', ' ').replaceFirstChar { it.uppercase() }.ifBlank { "Unknown" }
    }

    /** The line under it: "7 logins in “Argus”, signed in as sam@example.com" when ready, else the PC's own sentence. */
    fun statusLine(s: VaultStatus): String {
        if (s.state != READY) return forPhone(s.message).ifBlank { stateWord(s.state) }
        val n = s.logins ?: s.sites?.sumOf { it.accounts.size }
        val count = when (n) {
            null -> "Ready"
            0 -> "No logins in “${s.vaultName}” yet"
            1 -> "1 login in “${s.vaultName}”"
            else -> "$n logins in “${s.vaultName}”"
        }
        return count + (s.account?.takeIf { it.isNotBlank() }?.let { ", signed in as $it" } ?: "")
    }

    /** The PC's words say "this PC"; read on the phone, that's "your PC". */
    fun forPhone(text: String): String = text.replace("this PC", "your PC")

    /** "only casey@example.com", or "any account". */
    fun alwaysOkScope(a: VaultAlwaysOk): String =
        a.account?.takeIf { it.isNotBlank() }?.let { "only $it" } ?: "any account"

    /** What happened, in a few words. */
    fun outcomeWords(outcome: String): String = when (outcome) {
        "submitted" -> "Signed in"
        "filled" -> "Filled, not sent"
        "2fa" -> "Needed a code"
        "code" -> "Code not taken"
        "failed" -> "Didn't work"
        "declined" -> "You said no"
        else -> outcome.replaceFirstChar { it.uppercase() }.ifBlank { "Tried" }
    }

    /** True for outcomes that want the owner's eye (shown in the warm colour). */
    fun needsLook(outcome: String): Boolean = outcome == "2fa" || outcome == "code" || outcome == "failed"

    /** "github.com · casey-dev". */
    fun recentTitle(r: VaultSignIn): String =
        listOf(r.site, r.account.ifBlank { r.title }).filter { it.isNotBlank() }.joinToString(" · ")

    /** "Signed in · Always OK · 12 min ago". */
    fun recentLine(r: VaultSignIn, now: Long): String =
        listOfNotNull(
            outcomeWords(r.outcome),
            forPhone(r.approvedBy).takeIf { it.isNotBlank() },
            r.at.takeIf { it > 0 }?.let { ago((now - it).coerceAtLeast(0)) },
        ).joinToString(" · ")

    /** "just now", "12 min ago", "3 h ago" (rounded), "2 days ago". */
    fun ago(ms: Long): String {
        val m = ms / 60_000
        return when {
            m < 1 -> "just now"
            m < 60 -> "$m min ago"
            m < 24 * 60 - 30 -> "${(m + 30) / 60} h ago"
            else -> ((m + 12 * 60) / (24 * 60)).let { d -> if (d <= 1) "1 day ago" else "$d days ago" }
        }
    }

    /** What "Lock now" will do, and the auto-lock if one is set. */
    fun lockNote(s: VaultStatus, autoLockHours: Double): String {
        val what = if (s.sessionLock == true) "Locks Proton Pass on the PC until you unlock it there."
        else "Signs Proton Pass out on the PC until you sign in there again."
        if (autoLockHours <= 0) return what
        val h = if (autoLockHours % 1.0 == 0.0) autoLockHours.toLong().toString() else autoLockHours.toString()
        return "$what It also does this by itself after $h h without a sign-in."
    }
}
