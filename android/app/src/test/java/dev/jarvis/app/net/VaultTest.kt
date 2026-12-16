package dev.jarvis.app.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultTest {
    private fun el(s: String) = WireJson.parseToJsonElement(s)

    @Test
    fun settingsFromAnOlderCoreHaveNoVault() {
        val s = WireJson.decodeFromString(Settings.serializer(), """{"provider":"claude"}""")
        assertNull(s.vault)
    }

    @Test
    fun settingsVaultWithUnknownFields() {
        val s = WireJson.decodeFromString(
            Settings.serializer(),
            """{"vault":{"vaultName":"Argus","alwaysOk":[{"site":"github.com"},{"site":"bbc.co.uk","account":"b@example.com","future":1}],"autoLockHours":4,"newThing":true}}""",
        )
        val v = s.vault!!
        assertEquals("Argus", v.vaultName)
        assertEquals(2, v.alwaysOk.size)
        assertNull(v.alwaysOk[0].account)
        assertEquals("b@example.com", v.alwaysOk[1].account)
        assertEquals(4.0, v.autoLockHours, 0.0)
    }

    @Test
    fun settingsVaultMissingFieldsTakeDefaults() {
        val v = WireJson.decodeFromString(Settings.serializer(), """{"vault":{}}""").vault!!
        assertEquals("Argus", v.vaultName)
        assertTrue(v.alwaysOk.isEmpty())
        assertEquals(0.0, v.autoLockHours, 0.0)
    }

    @Test
    fun statusReady() {
        val s = Vault.parseStatus(
            el(
                """{"state":"ready","message":"Ready: 7 logins in \"Argus\".","vaultName":"Argus","version":"1.4.2","account":"sam@example.com",
                   "sessionLock":false,"logins":7,"sites":[{"site":"github.com","accounts":[{"title":"GitHub","username":"b-dev"}]}],
                   "console":null,"checkedAt":1764000000000,"later":{"x":1}}""",
            ),
        )!!
        assertEquals("ready", s.state)
        assertEquals(7, s.logins)
        assertNull(s.console)
        assertEquals("b-dev", s.sites!![0].accounts[0].username)
        assertEquals("Ready", Vault.stateWord(s.state))
        assertEquals("7 logins in “Argus”, signed in as sam@example.com", Vault.statusLine(s))
    }

    @Test
    fun statusReadyOneOrNone() {
        assertEquals("1 login in “Work”", Vault.statusLine(VaultStatus(state = "ready", vaultName = "Work", logins = 1)))
        assertEquals("No logins in “Argus” yet", Vault.statusLine(VaultStatus(state = "ready", logins = 0)))
        assertEquals("Ready", Vault.statusLine(VaultStatus(state = "ready")))
    }

    @Test
    fun statusNotInstalledHasOnlySomeFields() {
        val s = Vault.parseStatus(el("""{"state":"not-installed","message":"Proton Pass's command line (pass-cli) isn't installed on this PC.","vaultName":"Argus","checkedAt":1}"""))!!
        assertNull(s.version)
        assertNull(s.account)
        assertNull(s.logins)
        assertEquals("Not installed", Vault.stateWord(s.state))
        assertEquals("Proton Pass's command line (pass-cli) isn't installed on your PC.", Vault.statusLine(s))
    }

    @Test
    fun statusAFutureState() {
        val s = Vault.parseStatus(el("""{"state":"needs-update","message":""}"""))!!
        assertEquals("Needs update", Vault.stateWord(s.state))
        assertEquals("Needs update", Vault.statusLine(s))
    }

    @Test
    fun statusThatIsNotAnObject() {
        assertNull(Vault.parseStatus(null))
        assertNull(Vault.parseStatus(el("[1,2]")))
        assertNull(Vault.parseStatus(el("\"ready\"")))
    }

    @Test
    fun recentSkipsBadEntries() {
        val r = Vault.parseRecent(
            el(
                """[{"id":"vs_1","at":1000,"site":"github.com","account":"b-dev","title":"GitHub","outcome":"submitted","approvedBy":"Always OK","detail":"x","extra":[1]},
                   "junk", {"id":"vs_2"}, {"site":"safeway.com","outcome":"failed"}]""",
            ),
        )
        assertEquals(2, r.size)
        assertEquals("github.com", r[0].site)
        assertEquals("safeway.com", r[1].site)
        assertEquals("", r[1].account)
        assertTrue(Vault.parseRecent(null).isEmpty())
        assertTrue(Vault.parseRecent(el("{}")).isEmpty())
    }

    @Test
    fun anOlderCoresUnknownMethod() {
        assertTrue(Vault.isUnknownMethod(RpcException("Unknown method: vault.status")))
        assertFalse(Vault.isUnknownMethod(RpcException("Proton Pass isn't signed in on this PC.")))
        assertFalse(Vault.isUnknownMethod(NotConnectedException()))
    }

    @Test
    fun outcomeWording() {
        assertEquals("Signed in", Vault.outcomeWords("submitted"))
        assertEquals("Filled, not sent", Vault.outcomeWords("filled"))
        assertEquals("Needed a code", Vault.outcomeWords("2fa"))
        assertEquals("Code not taken", Vault.outcomeWords("code"))
        assertEquals("Didn't work", Vault.outcomeWords("failed"))
        assertEquals("You said no", Vault.outcomeWords("declined"))
        assertEquals("Paused", Vault.outcomeWords("paused"))
        assertTrue(Vault.needsLook("2fa") && Vault.needsLook("failed") && Vault.needsLook("code"))
        assertFalse(Vault.needsLook("submitted") || Vault.needsLook("declined"))
    }

    @Test
    fun recentRow() {
        val now = 10_000_000L
        val r = VaultSignIn(site = "github.com", account = "b-dev", title = "GitHub", outcome = "submitted", approvedBy = "Always OK", at = now - 12 * 60_000)
        assertEquals("github.com · b-dev", Vault.recentTitle(r))
        assertEquals("Signed in · Always OK · 12 min ago", Vault.recentLine(r, now))
        assertEquals("Didn't work · On your PC", Vault.recentLine(VaultSignIn(site = "k.com", outcome = "failed", approvedBy = "On this PC"), now))
        val bare = VaultSignIn(site = "x.com", title = "X", outcome = "declined")
        assertEquals("x.com · X", Vault.recentTitle(bare))
        assertEquals("You said no", Vault.recentLine(bare, now))
    }

    @Test
    fun agoIsRounded() {
        val min = 60_000L
        assertEquals("just now", Vault.ago(30_000))
        assertEquals("59 min ago", Vault.ago(59 * min))
        assertEquals("3 h ago", Vault.ago(179 * min))
        assertEquals("1 h ago", Vault.ago(60 * min))
        assertEquals("23 h ago", Vault.ago(23 * 60 * min))
        assertEquals("1 day ago", Vault.ago(26 * 60 * min))
        assertEquals("2 days ago", Vault.ago(50 * 60 * min))
    }

    @Test
    fun alwaysOkAndLockWording() {
        assertEquals("any account", Vault.alwaysOkScope(VaultAlwaysOk("github.com")))
        assertEquals("only b@example.com", Vault.alwaysOkScope(VaultAlwaysOk("bbc.co.uk", "b@example.com")))
        assertEquals("Signs Proton Pass out on the PC until you sign in there again.", Vault.lockNote(VaultStatus(state = "ready"), 0.0))
        assertEquals(
            "Locks Proton Pass on the PC until you unlock it there. It also does this by itself after 4 h without a sign-in.",
            Vault.lockNote(VaultStatus(state = "ready", sessionLock = true), 4.0),
        )
        assertTrue(Vault.lockNote(VaultStatus(), 1.5).endsWith("after 1.5 h without a sign-in."))
    }
}
