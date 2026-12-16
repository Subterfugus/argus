package dev.jarvis.app.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetPathTest {
    private val wifi = NetPath.Link(wifi = true, cellular = false, addresses = setOf("192.168.1.20"))
    private val mobile = NetPath.Link(wifi = false, cellular = true, addresses = setOf("10.40.1.2"))

    @Test
    fun wifiGivingWayToMobileDataIsANewRoute() {
        val p = NetPath<String>()
        p.up("100", wifi)
        p.up("101", mobile)
        val opened = p.route()
        assertEquals("100", p.primary()?.first)
        p.down("100")
        assertEquals("101", p.primary()?.first)
        assertTrue(NetPath.shouldReconnect(opened, p.route()))
    }

    @Test
    fun wifiComingBackIsANewRouteToo() {
        val p = NetPath<String>()
        p.up("101", mobile)
        val opened = p.route()
        p.up("102", wifi)
        assertTrue(NetPath.shouldReconnect(opened, p.route()))
    }

    @Test
    fun signalStrengthChangesNothing() {
        val p = NetPath<String>()
        assertTrue(p.up("100", wifi))
        assertFalse(p.up("100", wifi.copy()))
        val opened = p.route()
        p.up("101", mobile) // mobile data in the background while Wi-Fi works
        assertFalse(NetPath.shouldReconnect(opened, p.route()))
    }

    @Test
    fun wifiWithoutInternetDoesNotTakeOver() {
        val p = NetPath<String>()
        p.up("101", mobile)
        val opened = p.route()
        p.up("102", wifi.copy(validated = false))
        assertFalse(NetPath.shouldReconnect(opened, p.route()))
        p.up("102", wifi) // now it works: Android moves traffic there
        assertTrue(NetPath.shouldReconnect(opened, p.route()))
    }

    @Test
    fun aNewAddressOnTheSameNetworkIsANewRoute() {
        val p = NetPath<String>()
        p.up("100", wifi)
        val opened = p.route()
        p.up("100", wifi.copy(addresses = setOf("192.168.1.77")))
        assertTrue(NetPath.shouldReconnect(opened, p.route()))
    }

    @Test
    fun losingEverythingIsNotAReasonOnItsOwn() {
        val p = NetPath<String>()
        p.up("100", wifi)
        val opened = p.route()
        p.down("100")
        assertFalse(NetPath.shouldReconnect(opened, p.route()))
        assertFalse(NetPath.shouldReconnect(null, "100|"))
    }
}
