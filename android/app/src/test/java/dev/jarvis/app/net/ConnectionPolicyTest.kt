package dev.jarvis.app.net

import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionPolicyTest {
    private val hosts = listOf("Home-PC.local", "192.168.1.20", "100.101.102.103", "home-pc.tail1234.ts.net")

    @Test
    fun wifiStartsWithTheLastAddressThatWorked() {
        assertEquals(
            listOf("192.168.1.20", "100.101.102.103", "home-pc.tail1234.ts.net", "Home-PC.local"),
            ConnectionPolicy.raceOrder(hosts, "192.168.1.20", onMobile = false),
        )
        // Nothing remembered: Tailscale, LAN, names.
        assertEquals(
            listOf("100.101.102.103", "home-pc.tail1234.ts.net", "192.168.1.20", "Home-PC.local"),
            ConnectionPolicy.raceOrder(hosts, null, onMobile = false),
        )
    }

    @Test
    fun mobileDataPutsTailscaleFirstAndTheLanLast() {
        // A stale LAN address (last used at home) must not hold up the race on mobile data.
        val order = ConnectionPolicy.raceOrder(hosts, "192.168.1.20", onMobile = true)
        assertEquals(listOf("100.101.102.103", "home-pc.tail1234.ts.net", "Home-PC.local", "192.168.1.20"), order)
        // The last good Tailscale name goes ahead of the other Tailscale address.
        assertEquals("home-pc.tail1234.ts.net", ConnectionPolicy.raceOrder(hosts, "home-pc.tail1234.ts.net", onMobile = true).first())
    }

    @Test
    fun raceOrderDropsBlanksAndDuplicates() {
        assertEquals(listOf("100.64.0.1", "10.0.0.2"), ConnectionPolicy.raceOrder(listOf(" 10.0.0.2", "", "100.64.0.1", "10.0.0.2"), "gone", onMobile = false))
    }

    @Test
    fun backoffGrowsToThirtySecondsWithTheScreenOn() {
        val noJitter = object : Random() {
            override fun nextBits(bitCount: Int) = 0
        }
        assertEquals(1_000L, ConnectionPolicy.backoff(1, screenOn = true, random = noJitter))
        assertEquals(2_000L, ConnectionPolicy.backoff(2, screenOn = true, random = noJitter))
        assertEquals(16_000L, ConnectionPolicy.backoff(5, screenOn = true, random = noJitter))
        assertEquals(30_000L, ConnectionPolicy.backoff(6, screenOn = true, random = noJitter))
        assertEquals(30_000L, ConnectionPolicy.backoff(60, screenOn = true, random = noJitter))
    }

    @Test
    fun backoffIsMinutesWithTheScreenOff() {
        val noJitter = object : Random() {
            override fun nextBits(bitCount: Int) = 0
        }
        assertEquals(30_000L, ConnectionPolicy.backoff(1, screenOn = false, random = noJitter))
        assertEquals(128_000L, ConnectionPolicy.backoff(8, screenOn = false, random = noJitter))
        assertEquals(300_000L, ConnectionPolicy.backoff(20, screenOn = false, random = noJitter))
        repeat(200) {
            val b = ConnectionPolicy.backoff(it + 1, screenOn = false)
            assertTrue("$b", b in 30_000L..400_000L)
        }
    }

    @Test
    fun aCertificateMismatchIsTheReasonShown() {
        val f = ConnectionPolicy.worst(listOf(ConnectionPolicy.Failure.TIMEOUT, ConnectionPolicy.Failure.CERT_MISMATCH, ConnectionPolicy.Failure.UNREACHABLE))
        assertEquals(ConnectionPolicy.Failure.CERT_MISMATCH, f)
        assertEquals(ConnectionPolicy.Failure.UNREACHABLE, ConnectionPolicy.worst(listOf(ConnectionPolicy.Failure.TIMEOUT, ConnectionPolicy.Failure.UNREACHABLE)))
    }

    private val zone = ZoneId.of("Europe/London")
    private fun at(y: Int, mo: Int, d: Int, h: Int, mi: Int) = ZonedDateTime.of(y, mo, d, h, mi, 0, 0, zone).toInstant().toEpochMilli()

    @Test
    fun offlineSinceClock() {
        val now = at(2026, 11, 20, 14, 0)
        assertEquals("9:12", ConnStatus.clock(at(2026, 11, 20, 9, 12), now, true, zone, Locale.UK))
        assertEquals("9:12 pm", ConnStatus.clock(at(2026, 11, 19, 21, 12), at(2026, 11, 19, 23, 0), false, zone, Locale.UK).lowercase())
        assertEquals("Wed 21:05", ConnStatus.clock(at(2026, 11, 18, 21, 5), now, true, zone, Locale.UK))
        assertEquals("1 Nov", ConnStatus.clock(at(2026, 11, 1, 8, 0), now, true, zone, Locale.UK))
    }

    @Test
    fun statusWordsSayHowLongAndWhy() {
        val since = System.currentTimeMillis() - 60_000
        val off = ConnState.Offline("Home-PC", "Not reachable", retryAt = 1, since = since)
        assertTrue(ConnStatus.pill(off, System.currentTimeMillis(), true).startsWith("Offline since "))
        assertTrue(ConnStatus.notification(off, System.currentTimeMillis(), true).startsWith("Home-PC offline since "))
        // A new retry time alone doesn't change the notification line.
        assertEquals(
            ConnStatus.notification(off, System.currentTimeMillis(), true),
            ConnStatus.notification(off.copy(retryAt = 99), System.currentTimeMillis(), true),
        )
        val cert = off.copy(reason = ConnectionPolicy.describe(ConnectionPolicy.Failure.CERT_MISMATCH), needsRepair = true)
        assertEquals("Re-pair needed", ConnStatus.pill(cert, System.currentTimeMillis(), true))
        assertTrue(ConnStatus.detail(cert, System.currentTimeMillis(), true).contains("certificate changed"))
        assertTrue(ConnStatus.detail(off, System.currentTimeMillis(), true).endsWith("Not reachable. Retrying."))
    }
}
