package dev.jarvis.app.net

import android.util.Log
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Wake-on-LAN: the magic packet, and whether the phone is on the PC's network to send it. */
object WakeOnLan {
    /** The ports WOL listeners use (9 "discard" is the usual one, 7 "echo" the other). */
    val PORTS = listOf(9, 7)

    /** "aa:bb:cc:dd:ee:ff" (or with dashes, or bare) → its 6 bytes; null when it isn't a MAC. */
    fun parseMac(mac: String): ByteArray? {
        val hex = mac.trim().replace(":", "").replace("-", "").replace(".", "")
        if (hex.length != 12 || hex.any { it.digitToIntOrNull(16) == null }) return null
        val bytes = ByteArray(6) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
        return if (bytes.all { it == 0.toByte() }) null else bytes
    }

    /** 6 × 0xFF, then the MAC 16 times: 102 bytes. */
    fun magicPacket(mac: ByteArray): ByteArray {
        require(mac.size == 6) { "A MAC is 6 bytes" }
        val out = ByteArray(6 + 16 * 6) { 0xFF.toByte() }
        for (i in 0 until 16) mac.copyInto(out, 6 + i * 6)
        return out
    }

    /** Whether [other] is inside [ip]/[prefix] (IPv4 dotted quads). */
    fun sameSubnet(ip: String, prefix: Int, other: String): Boolean {
        val a = ipv4(ip) ?: return false
        val b = ipv4(other) ?: return false
        if (prefix !in 1..32) return false
        val mask = if (prefix == 32) -1 else (-1 shl (32 - prefix))
        return (a and mask) == (b and mask)
    }

    /** The phone's own IPv4 [addresses] (with prefix lengths) put it on the same LAN as one of [targets]. */
    fun onPcLan(addresses: List<Pair<String, Int>>, targets: List<WakeTarget>): Boolean =
        targets.any { t -> addresses.any { (ip, prefix) -> sameSubnet(ip, prefix, t.address) } }

    private fun ipv4(s: String): Int? {
        val p = s.trim().split('.')
        if (p.size != 4) return null
        var v = 0
        for (part in p) {
            val n = part.toIntOrNull() ?: return null
            if (n !in 0..255) return null
            v = (v shl 8) or n
        }
        return v
    }

    /** Sends the magic packet for each target to its subnet's broadcast and to 255.255.255.255. Returns how many went. */
    suspend fun send(targets: List<WakeTarget>): Int = withContext(Dispatchers.IO) {
        var sent = 0
        runCatching {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                for (t in targets) {
                    val mac = parseMac(t.mac) ?: continue
                    val packet = magicPacket(mac)
                    val dests = listOfNotNull(t.broadcast.takeIf { ipv4(it) != null }, "255.255.255.255").distinct()
                    for (d in dests) for (port in PORTS) {
                        runCatching {
                            sock.send(DatagramPacket(packet, packet.size, InetAddress.getByName(d), port))
                            sent++
                        }.onFailure { Log.i("WakeOnLan", "to $d:$port: ${it.message}") }
                    }
                }
            }
        }.onFailure { Log.w("WakeOnLan", "Couldn't send", it) }
        sent
    }
}
