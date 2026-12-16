package dev.jarvis.app.net

/**
 * The physical networks under the phone (Wi-Fi, mobile data, ethernet; never a VPN), and which one traffic most
 * likely leaves by. With Tailscale up the default network is the VPN, which stays the same when Wi-Fi gives way
 * to mobile data, so the socket's real route is watched here. Pure; [K] is a network handle.
 */
class NetPath<K> {
    data class Link(
        val wifi: Boolean,
        val cellular: Boolean,
        /** Android checked it reaches the internet. */
        val validated: Boolean = true,
        val addresses: Set<String> = emptySet(),
    )

    private val links = LinkedHashMap<K, Link>()

    /** Records [key]'s current state. True when that changed anything (signal-strength updates don't). */
    @Synchronized
    fun up(key: K, link: Link): Boolean {
        val before = links[key]
        links[key] = link
        return before != link
    }

    @Synchronized
    fun down(key: K): Boolean = links.remove(key) != null

    @Synchronized
    fun link(key: K): Link? = links[key]

    /**
     * Where traffic goes: a working Wi-Fi/ethernet, then working mobile data, then whatever is there (Android
     * keeps mobile data as the route while Wi-Fi has no internet). The newest of a kind wins a tie.
     */
    @Synchronized
    fun primary(): Pair<K, Link>? {
        val all = links.entries.toList()
        return (
            all.lastOrNull { it.value.wifi && it.value.validated }
                ?: all.lastOrNull { it.value.cellular && it.value.validated }
                ?: all.lastOrNull { it.value.wifi }
                ?: all.lastOrNull { it.value.cellular }
                ?: all.lastOrNull()
            )?.toPair()
    }

    /** A fingerprint of the route: which network, and its addresses. null = no network at all. */
    @Synchronized
    fun route(): String? = primary()?.let { (k, l) -> "$k|${l.addresses.sorted().joinToString(",")}" }

    companion object {
        /**
         * Whether a socket opened on route [opened] should be dropped now that the route has settled on [now].
         * Losing every network isn't a reason by itself (there's nothing to reconnect over, and the socket fails on
         * its own); nor is a socket opened before any network was known.
         */
        fun shouldReconnect(opened: String?, now: String?): Boolean = opened != null && now != null && opened != now
    }
}
