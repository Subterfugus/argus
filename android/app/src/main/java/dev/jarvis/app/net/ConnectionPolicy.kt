package dev.jarvis.app.net

import kotlin.random.Random

/** Pure rules for reaching the PC: which address to try first, how long to wait between rounds, what to say. */
object ConnectionPolicy {
    /** Each further address starts this long after the previous one, unless an earlier one has already failed. */
    const val STAGGER_MS = 250L

    /** Longest wait between rounds while the screen is on. */
    const val SCREEN_ON_CAP_MS = 30_000L

    /** Longest wait between rounds while the screen is off: retrying every 30 s all night costs battery. */
    const val SCREEN_OFF_CAP_MS = 5 * 60_000L

    /**
     * The order the race starts the PC's addresses in. On Wi-Fi the last address that worked goes first (usually
     * the LAN, the quickest). On mobile data a LAN address can't answer, so Tailscale goes first and the LAN last.
     */
    fun raceOrder(hosts: List<String>, lastHost: String?, onMobile: Boolean): List<String> {
        val sorted = CoreClient.sortHosts(hosts)
        if (onMobile) {
            val (lan, rest) = sorted.partition { isPrivateLan(it) }
            // Tailscale first (the last good one ahead of other Tailscale names), then the rest, LAN at the end.
            return rest.sortedWith(compareBy({ CoreClient.hostRank(it) }, { it != lastHost })) + lan
        }
        if (lastHost == null || lastHost !in sorted) return sorted
        return listOf(lastHost) + sorted.filter { it != lastHost }
    }

    fun isPrivateLan(h: String): Boolean {
        val p = h.split('.').mapNotNull { it.toIntOrNull() }
        if (p.size != 4) return false
        return p[0] == 10 || (p[0] == 192 && p[1] == 168) || (p[0] == 172 && p[1] in 16..31)
    }

    /** How long the link may stay silent before the phone checks it: often while the screen is on, rarely while off. */
    fun keepAliveMs(screenOn: Boolean): Long = if (screenOn) 15_000L else 90_000L

    /** How long that check waits for the PC. */
    fun probeTimeoutMs(screenOn: Boolean): Long = if (screenOn) 10_000L else 20_000L

    /** A failure a sleeping PC would give (nothing answers), rather than one it would explain. */
    fun mayBeAsleep(f: Failure): Boolean = f == Failure.UNREACHABLE || f == Failure.TIMEOUT

    /** Wait before the next round after [failures] failed rounds in a row (1 = the first failure). Jittered by up to a third. */
    fun backoff(failures: Int, screenOn: Boolean, random: Random = Random.Default): Long {
        val cap = if (screenOn) SCREEN_ON_CAP_MS else SCREEN_OFF_CAP_MS
        val base = (1_000L shl (failures - 1).coerceIn(0, 20)).coerceAtMost(cap)
        // Screen off: never retry sooner than 30 s; the next app open or network change retries at once anyway.
        val floor = if (screenOn) 0L else SCREEN_ON_CAP_MS
        val b = maxOf(base, floor)
        return (b + random.nextLong(0, b / 3 + 1)).coerceAtMost(cap + cap / 3)
    }

    /** Why a round failed, as the status shows it. REMOTE_OFF: the PC closed with 4403 (remote access switched off). */
    enum class Failure { CERT_MISMATCH, REMOTE_OFF, HOST_NOT_FOUND, UNREACHABLE, TIMEOUT, OTHER }

    /** Something the user can do about it, said instead of the plain reason. */
    enum class Hint { TAILSCALE_OFF, NO_TAILSCALE_ADDRESS, REMOTE_OFF }

    fun isTailscale(h: String): Boolean = CoreClient.hostRank(h.trim()) == 0

    /**
     * [offPcNetwork]: on mobile data, or on a Wi-Fi that isn't the PC's (known from its wake details). [vpnUp]: a VPN is running on the phone. [remoteOffSeen]: the PC said
     * remote access is off and hasn't been reached since (once it stops listening, later tries are just refused).
     */
    fun hint(failure: Failure, hosts: List<String>, offPcNetwork: Boolean, vpnUp: Boolean, remoteOffSeen: Boolean): Hint? = when {
        failure == Failure.CERT_MISMATCH -> null
        failure == Failure.REMOTE_OFF -> Hint.REMOTE_OFF
        remoteOffSeen && failure != Failure.HOST_NOT_FOUND -> Hint.REMOTE_OFF
        !offPcNetwork -> null
        hosts.none(::isTailscale) -> Hint.NO_TAILSCALE_ADDRESS
        !vpnUp -> Hint.TAILSCALE_OFF
        else -> null
    }

    /** The reason shown in the status, with [hint] taking the place of the plain one. */
    fun describe(f: Failure, hint: Hint?, pcName: String): String = when (hint) {
        Hint.TAILSCALE_OFF -> "Tailscale is off on this phone"
        Hint.NO_TAILSCALE_ADDRESS -> "This pairing has no Tailscale address, so mobile data can't reach it"
        Hint.REMOTE_OFF -> "Remote access is off on $pcName"
        null -> describe(f)
    }

    /**
     * The pairing's addresses after a welcome: the PC's current ones first, the one this connection used, then the
     * older ones (an address the PC doesn't list right now, say Tailscale restarting, may work again). Odd strings from
     * the PC are dropped; at most [MAX_HOSTS].
     */
    fun mergeHosts(old: List<String>, fresh: List<String>, connectedVia: String): List<String> =
        (fresh.map { it.trim() }.filter(::plausibleHost) + connectedVia + old)
            .filter { it.isNotBlank() }
            .distinct()
            .take(MAX_HOSTS)

    const val MAX_HOSTS = 8

    private val HOST_CHARS = Regex("^[A-Za-z0-9._:-]{1,253}$")
    fun plausibleHost(h: String): Boolean = HOST_CHARS.matches(h) && !h.startsWith("127.") && h != "localhost" && h != "::1"

    /**
     * The reason to show after every address failed. A certificate that doesn't match is the one that needs the
     * user (re-pair), so it wins; "not reachable" says more than a timeout.
     */
    fun worst(reasons: List<Failure>): Failure? = reasons.minByOrNull {
        when (it) {
            Failure.CERT_MISMATCH -> 0
            Failure.REMOTE_OFF -> 1
            Failure.UNREACHABLE -> 1
            Failure.TIMEOUT -> 2
            Failure.HOST_NOT_FOUND -> 3
            Failure.OTHER -> 4
        }
    }

    fun describe(f: Failure): String = when (f) {
        Failure.CERT_MISMATCH -> "Its certificate changed. Re-pair this phone."
        Failure.REMOTE_OFF -> "Remote access is off on the PC"
        Failure.HOST_NOT_FOUND -> "Its address wasn't found"
        Failure.UNREACHABLE -> "Not reachable"
        Failure.TIMEOUT -> "No answer"
        Failure.OTHER -> "Network error"
    }
}
