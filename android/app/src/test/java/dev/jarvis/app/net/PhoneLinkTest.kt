package dev.jarvis.app.net

import dev.jarvis.app.net.ConnectionPolicy.Failure
import dev.jarvis.app.net.ConnectionPolicy.Hint
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phone's link to the PC: offline hints, merged addresses, Wake-on-LAN, tool time limits, the keep-alive. */
class PhoneLinkTest {
    private val withTs = listOf("192.168.1.20", "100.101.1.2")
    private val lanOnly = listOf("192.168.1.20", "home-pc")

    @Test
    fun tailscaleOffOnMobileData() {
        assertEquals(Hint.TAILSCALE_OFF, ConnectionPolicy.hint(Failure.TIMEOUT, withTs, offPcNetwork = true, vpnUp = false, remoteOffSeen = false))
        // Tailscale is up: nothing for the user to do about it here.
        assertNull(ConnectionPolicy.hint(Failure.TIMEOUT, withTs, offPcNetwork = true, vpnUp = true, remoteOffSeen = false))
        // At home: the plain reason.
        assertNull(ConnectionPolicy.hint(Failure.UNREACHABLE, withTs, offPcNetwork = false, vpnUp = false, remoteOffSeen = false))
        // A .ts.net name counts as a Tailscale address.
        assertEquals(Hint.TAILSCALE_OFF, ConnectionPolicy.hint(Failure.TIMEOUT, listOf("home-pc.tail1.ts.net"), true, false, false))
    }

    @Test
    fun pairingWithoutTailscale() {
        assertEquals(Hint.NO_TAILSCALE_ADDRESS, ConnectionPolicy.hint(Failure.TIMEOUT, lanOnly, offPcNetwork = true, vpnUp = true, remoteOffSeen = false))
    }

    @Test
    fun remoteAccessOffWinsAndSticksUntilReached() {
        assertEquals(Hint.REMOTE_OFF, ConnectionPolicy.hint(Failure.REMOTE_OFF, withTs, false, false, false))
        // The PC stops listening after the 4403: later tries are refused, and still mean remote access is off.
        assertEquals(Hint.REMOTE_OFF, ConnectionPolicy.hint(Failure.UNREACHABLE, withTs, true, false, remoteOffSeen = true))
        // A changed certificate is the one that needs re-pairing, whatever else.
        assertNull(ConnectionPolicy.hint(Failure.CERT_MISMATCH, withTs, true, false, remoteOffSeen = true))
        assertEquals("Remote access is off on Home-PC", ConnectionPolicy.describe(Failure.REMOTE_OFF, Hint.REMOTE_OFF, "Home-PC"))
        assertEquals("Tailscale is off on this phone", ConnectionPolicy.describe(Failure.TIMEOUT, Hint.TAILSCALE_OFF, "Home-PC"))
        assertEquals("No answer", ConnectionPolicy.describe(Failure.TIMEOUT, null, "Home-PC"))
        assertEquals(Failure.REMOTE_OFF, ConnectionPolicy.worst(listOf(Failure.TIMEOUT, Failure.REMOTE_OFF)))
    }

    @Test
    fun hostsFromTheWelcomeComeFirstAndOldOnesStay() {
        val merged = ConnectionPolicy.mergeHosts(
            old = listOf("192.168.1.20", "100.101.1.2", "home-pc"),
            fresh = listOf("192.168.1.31", "100.101.1.2", "home-pc", "127.0.0.1", "bad host!", ""),
            connectedVia = "100.101.1.2",
        )
        assertEquals(listOf("192.168.1.31", "100.101.1.2", "home-pc", "192.168.1.20"), merged)
        val many = (1..20).map { "192.168.1.$it" }
        assertEquals(ConnectionPolicy.MAX_HOSTS, ConnectionPolicy.mergeHosts(many, many.reversed(), "192.168.1.5").size)
    }

    @Test
    fun magicPacketIsSixFfThenTheMacSixteenTimes() {
        val mac = WakeOnLan.parseMac("AA:bb:cc:dd:ee:01")!!
        assertArrayEquals(byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte(), 0xDD.toByte(), 0xEE.toByte(), 0x01), mac)
        val p = WakeOnLan.magicPacket(mac)
        assertEquals(102, p.size)
        for (i in 0 until 6) assertEquals(0xFF.toByte(), p[i])
        for (rep in 0 until 16) assertArrayEquals(mac, p.copyOfRange(6 + rep * 6, 12 + rep * 6))
        assertArrayEquals(mac, WakeOnLan.parseMac("aa-bb-cc-dd-ee-01"))
        assertNull(WakeOnLan.parseMac("00:00:00:00:00:00"))
        assertNull(WakeOnLan.parseMac("aa:bb:cc"))
        assertNull(WakeOnLan.parseMac("zz:bb:cc:dd:ee:01"))
    }

    @Test
    fun onThePcLan() {
        assertTrue(WakeOnLan.sameSubnet("192.168.1.44", 24, "192.168.1.20"))
        assertFalse(WakeOnLan.sameSubnet("192.168.2.44", 24, "192.168.1.20"))
        assertTrue(WakeOnLan.sameSubnet("10.0.3.4", 16, "10.0.200.1"))
        assertFalse(WakeOnLan.sameSubnet("10.0.3.4", 0, "10.0.200.1"))
        val pc = listOf(WakeTarget("aa:bb:cc:dd:ee:01", "192.168.1.20", "192.168.1.255"))
        assertTrue(WakeOnLan.onPcLan(listOf("192.168.1.44" to 24), pc))
        assertFalse(WakeOnLan.onPcLan(listOf("172.20.10.3" to 28), pc))
        assertFalse(WakeOnLan.onPcLan(emptyList(), pc))
        assertTrue(ConnectionPolicy.mayBeAsleep(Failure.TIMEOUT))
        assertFalse(ConnectionPolicy.mayBeAsleep(Failure.CERT_MISMATCH))
    }

    @Test
    fun phoneShellGetsItsOwnTimeoutPlusSlack() {
        fun args(v: Any?) = JsonObject(if (v == null) emptyMap() else mapOf("timeout_seconds" to if (v is Number) JsonPrimitive(v) else JsonPrimitive(v.toString())))
        assertEquals(35_000L, ToolTimeouts.forInvoke("phone_shell", args(null)))
        assertEquals(135_000L, ToolTimeouts.forInvoke("phone_shell", args(120)))
        assertEquals(135_000L, ToolTimeouts.forInvoke("phone_shell", args(900)))
        assertEquals(75_000L, ToolTimeouts.forInvoke("phone_shell", args("60")))
        assertEquals(35_000L, ToolTimeouts.forInvoke("phone_shell", args("soon")))
        assertEquals(ToolTimeouts.DEFAULT_MS, ToolTimeouts.forInvoke("phone_battery", args(120)))
        assertTrue(ToolTimeouts.timedOut("phone_shell", 135_000).contains("may still be running"))
    }

    @Test
    fun keepAliveIsRareWithTheScreenOff() {
        assertEquals(15_000L, ConnectionPolicy.keepAliveMs(screenOn = true))
        assertTrue(ConnectionPolicy.keepAliveMs(screenOn = false) in 60_000L..120_000L)
    }

    @Test
    fun welcomeWithHostsAndWakeDecodes() {
        val w = WireJson.decodeFromString(
            WelcomeMsg.serializer(),
            """{"t":"welcome","protocol":1,"coreVersion":"1.12.0","desktopName":"Home-PC","hosts":["100.101.1.2","192.168.1.20"],"wake":[{"mac":"aa:bb:cc:dd:ee:01","address":"192.168.1.20","broadcast":"192.168.1.255"}]}""",
        )
        assertEquals(listOf("100.101.1.2", "192.168.1.20"), w.hosts)
        assertEquals("192.168.1.255", w.wake!!.single().broadcast)
        // An older PC: neither.
        val old = WireJson.decodeFromString(WelcomeMsg.serializer(), """{"t":"welcome","protocol":1,"desktopName":"Home-PC"}""")
        assertNull(old.hosts)
        assertNull(old.wake)
    }

    @Test
    fun welcomeSaysWhetherThePcEnforcesLockedTurns() {
        val w = WireJson.decodeFromString(WelcomeMsg.serializer(), """{"t":"welcome","protocol":1,"coreVersion":"1.18.0","desktopName":"Home-PC","lockedTurns":true}""")
        assertEquals(true, w.lockedTurns)
        // An older PC ignores chat.send's locked flag: the phone then holds locked asks for the unlock.
        val old = WireJson.decodeFromString(WelcomeMsg.serializer(), """{"t":"welcome","protocol":1,"coreVersion":"1.17.5","desktopName":"Home-PC"}""")
        assertEquals(false, old.lockedTurns)
    }
}
