package dev.jarvis.app.update

import android.content.pm.PackageInstaller
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.DeviceUpdate
import dev.jarvis.app.net.UpdateCheckResult
import dev.jarvis.app.net.WireJson
import java.security.MessageDigest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateLogicTest {
    private val bytes = "not really an apk".toByteArray()
    private val sha = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    private fun upd(version: String = "1.3.3", path: String = "/update/abc") =
        DeviceUpdate(version = version, versionCode = 5, size = bytes.size.toLong(), sha256 = sha, path = path, from = "Home PC")

    // ── wire ──

    @Test
    fun decodesCheckResult() {
        val r = WireJson.decodeFromString(
            UpdateCheckResult.serializer(),
            """{"update":{"platform":"android","version":"1.3.3","versionCode":5,"size":123,"sha256":"ab","path":"/update/x","from":"Desk","extra":1}}""",
        )
        assertEquals("1.3.3", r.update!!.version)
        assertEquals(5, r.update!!.versionCode)
        assertEquals(123L, r.update!!.size)
        assertEquals("Desk", r.update!!.from)
        assertNull(WireJson.decodeFromString(UpdateCheckResult.serializer(), """{"update":null}""").update)
        assertNull(WireJson.decodeFromString(UpdateCheckResult.serializer(), """{}""").update)
    }

    // ── download URL ──

    @Test
    fun downloadUrlUsesConnectedEndpoint() {
        assertEquals("https://100.64.0.20:7718/update/3f9c", CoreClient.httpsUrl("100.64.0.20", 7718, "/update/3f9c"))
        assertEquals("https://desk.tail.ts.net:7718/update/a?b=1", CoreClient.httpsUrl("desk.tail.ts.net", 7718, "/update/a?b=1"))
        assertEquals("https://[fd7a::1]:7718/update/a", CoreClient.httpsUrl("fd7a::1", 7718, "/update/a"))
    }

    @Test
    fun downloadUrlRejectsPathsThatLeaveTheHost() {
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "update/a"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "//evil.example/a"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "https://evil.example/a"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "/@evil.example"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "/\\evil"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, "/a b"))
        assertNull(CoreClient.httpsUrl("10.0.0.2", 7718, ""))
    }

    // ── versions ──

    @Test
    fun versionComparison() {
        assertTrue(UpdateLogic.isNewer("1.3.3", "1.3.2"))
        assertTrue(UpdateLogic.isNewer("1.10.0", "1.9.9"))
        assertTrue(UpdateLogic.isNewer("1.3.3", "1.3.2-debug"))
        assertTrue(UpdateLogic.isNewer("1.3.0.1", "1.3"))
        assertFalse(UpdateLogic.isNewer("1.3.3", "1.3.3-debug"))
        assertFalse(UpdateLogic.isNewer("1.3", "1.3.0"))
        assertFalse(UpdateLogic.isNewer("1.3.2", "1.3.3"))
        assertTrue(UpdateLogic.isNewer("v2.0", "1.9"))
    }

    // ── dismissed version ──

    @Test
    fun dismissedVersionStaysHiddenNewerShowsAgain() {
        assertFalse(UpdateLogic.dismissedHides("1.3.3", null))
        assertTrue(UpdateLogic.dismissedHides("1.3.3", "1.3.3"))
        assertTrue(UpdateLogic.dismissedHides("1.3.2", "1.3.3"))
        assertFalse(UpdateLogic.dismissedHides("1.3.4", "1.3.3"))
    }

    @Test
    fun visibility() {
        val offer = UpdateOffer(upd())
        assertSame(offer, UpdateLogic.visible(offer, "1.3.2", null))
        assertNull(UpdateLogic.visible(null, "1.3.2", null))
        // Already on that version: the card goes away.
        assertNull(UpdateLogic.visible(offer, "1.3.3", null))
        assertNull(UpdateLogic.visible(offer, "1.3.3-debug", null))
        // "Not now" for this version.
        assertNull(UpdateLogic.visible(offer, "1.3.2", "1.3.3"))
        // Already started: keep showing progress.
        val busy = offer.copy(phase = UpdatePhase.Downloading(40))
        assertSame(busy, UpdateLogic.visible(busy, "1.3.2", "1.3.3"))
        // A newer one than the dismissed version shows again.
        val newer = UpdateOffer(upd("1.3.4"))
        assertSame(newer, UpdateLogic.visible(newer, "1.3.2", "1.3.3"))
    }

    // ── check results ──

    @Test
    fun checkResultsFoldIntoTheOffer() {
        // New offer.
        assertEquals(UpdateOffer(upd()), UpdateLogic.onCheck(null, upd()))
        // Nothing newer any more: card clears.
        assertNull(UpdateLogic.onCheck(UpdateOffer(upd()), null))
        // Same version: fresh ticket, phase kept.
        val failed = UpdateOffer(upd(path = "/update/old"), UpdatePhase.Failed("x"))
        val refreshed = UpdateLogic.onCheck(failed, upd(path = "/update/new"))!!
        assertEquals("/update/new", refreshed.update.path)
        assertEquals(UpdatePhase.Failed("x"), refreshed.phase)
        // Newer version replaces and resets.
        assertEquals(UpdateOffer(upd("1.3.4")), UpdateLogic.onCheck(failed, upd("1.3.4")))
        // Work in progress is never interrupted.
        val busy = UpdateOffer(upd(), UpdatePhase.Installing)
        assertSame(busy, UpdateLogic.onCheck(busy, null))
        assertSame(busy, UpdateLogic.onCheck(busy, upd("1.3.4")))
    }

    // ── verification ──

    @Test
    fun verifiesSizeAndHash() {
        val digest = UpdateLogic.sha256(bytes.inputStream())
        assertEquals(sha, digest)
        assertEquals(Verify.OK, UpdateLogic.verify(bytes.size.toLong(), digest, upd()))
        assertEquals(Verify.OK, UpdateLogic.verify(bytes.size.toLong(), digest.uppercase(), upd()))
        assertEquals(Verify.WRONG_SIZE, UpdateLogic.verify(bytes.size - 1L, digest, upd()))
        val tampered = bytes.copyOf().also { it[0] = 'N'.code.toByte() }
        assertEquals(Verify.WRONG_HASH, UpdateLogic.verify(tampered.size.toLong(), UpdateLogic.sha256(tampered.inputStream()), upd()))
    }

    @Test
    fun knownSha256() {
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            UpdateLogic.sha256(ByteArray(0).inputStream()),
        )
    }

    @Test
    fun progressAndTickets() {
        assertEquals(0, UpdateLogic.percent(0, 100))
        assertEquals(42, UpdateLogic.percent(42, 100))
        assertEquals(100, UpdateLogic.percent(100, 100))
        assertEquals(100, UpdateLogic.percent(150, 100))
        assertEquals(0, UpdateLogic.percent(5, 0))
        assertEquals(49, UpdateLogic.percent(25_000_000_000, 50_000_000_001))
        assertTrue(UpdateLogic.ticketExpired(404))
        assertTrue(UpdateLogic.ticketExpired(410))
        assertFalse(UpdateLogic.ticketExpired(500))
    }

    // ── card ──

    @Test
    fun cardStates() {
        val ready = UpdateLogic.card(UpdateOffer(upd()))
        assertEquals("Argus 1.3.3 is ready", ready.title)
        assertEquals("Update from Home PC.", ready.body)
        assertEquals("Update", ready.action)
        assertTrue(ready.showNotNow)

        val dl = UpdateLogic.card(UpdateOffer(upd(), UpdatePhase.Downloading(42)))
        assertEquals("Downloading… 42%", dl.body)
        assertNull(dl.action)
        assertFalse(dl.showNotNow)
        assertEquals(0.42f, dl.progress!!, 0.0001f)

        val inst = UpdateLogic.card(UpdateOffer(upd(), UpdatePhase.Installing))
        assertEquals("Installing…", inst.body)
        assertTrue(inst.working)
        assertNull(inst.action)

        val perm = UpdateLogic.card(UpdateOffer(upd(), UpdatePhase.NeedsPermission))
        assertEquals("Allow Argus to install updates, then tap Update again.", perm.body)
        assertEquals("Update", perm.action)

        val err = UpdateLogic.card(UpdateOffer(upd(), UpdatePhase.Failed(UpdateLogic.mismatchError("Home PC"))))
        assertEquals("The download didn't match what Home PC sent. Try again.", err.body)
        assertEquals("Try again", err.action)
        assertTrue(err.isError)
    }

    @Test
    fun plainErrors() {
        assertEquals(
            "Couldn't download the update. Make sure you're connected to Home PC and try again.",
            UpdateLogic.downloadError("Home PC"),
        )
        assertEquals("Couldn't download the update. Make sure you're connected to your PC and try again.", UpdateLogic.downloadError(" "))
        assertEquals("The update was cancelled.", UpdateLogic.installError(PackageInstaller.STATUS_FAILURE_ABORTED, "User rejected"))
        assertEquals("Couldn't install the update: INSTALL_FAILED_X.", UpdateLogic.installError(PackageInstaller.STATUS_FAILURE, "INSTALL_FAILED_X."))
        assertEquals("Couldn't install the update.", UpdateLogic.installError(PackageInstaller.STATUS_FAILURE, null))
        val all = listOf(
            PackageInstaller.STATUS_FAILURE, PackageInstaller.STATUS_FAILURE_BLOCKED, PackageInstaller.STATUS_FAILURE_CONFLICT,
            PackageInstaller.STATUS_FAILURE_INCOMPATIBLE, PackageInstaller.STATUS_FAILURE_INVALID, PackageInstaller.STATUS_FAILURE_STORAGE,
        ).map { UpdateLogic.installError(it, "detail") }
        assertTrue(all.none { it.contains('!') })
    }
}
