package dev.jarvis.app.ui.settings

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.Vault
import dev.jarvis.app.net.VaultSignIn
import dev.jarvis.app.net.VaultStatus
import dev.jarvis.app.ui.components.Card
import dev.jarvis.app.ui.components.SectionLabel
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private sealed interface VaultView {
    data object Loading : VaultView
    data object Offline : VaultView
    /** The PC's Argus is older than 1.15. */
    data object TooOld : VaultView
    data class Failed(val why: String) : VaultView
    data class Loaded(val status: VaultStatus, val recent: List<VaultSignIn>) : VaultView
}

/**
 * "Passwords": Proton Pass sign-ins on the PC, read-only here. The always-OK list and the sign-in live on the PC
 * (Settings → Passwords there); the phone may only lock Proton Pass.
 */
@Composable
fun PasswordsSection(tick: Int) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    val settings by g.store.settings.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val connected = conn is ConnState.Connected
    var view by remember { mutableStateOf<VaultView>(VaultView.Loading) }
    var locking by remember { mutableStateOf(false) }

    suspend fun load(refresh: Boolean) {
        if (!g.client.state.value.let { it is ConnState.Connected }) {
            view = VaultView.Offline
            return
        }
        view = try {
            val status = Vault.parseStatus(g.client.rpc(Methods.VAULT_STATUS, buildJsonObject { put("refresh", refresh) }, 30_000))
            if (status == null) VaultView.Failed("Your PC sent something this app can't read.")
            else {
                val recent = runCatching { Vault.parseRecent(g.client.rpc(Methods.VAULT_RECENT, buildJsonObject { put("limit", 10) })) }.getOrDefault(emptyList())
                VaultView.Loaded(status, recent.take(10))
            }
        } catch (e: Exception) {
            when {
                Vault.isUnknownMethod(e) -> VaultView.TooOld
                g.client.state.value !is ConnState.Connected -> VaultView.Offline
                else -> VaultView.Failed("Couldn't ask your PC: ${e.message ?: "no answer"}")
            }
        }
    }

    // Refreshed on open, on coming back to the screen, and when the link comes back.
    LaunchedEffect(connected, tick) { load(refresh = true) }

    val vaultSettings = settings?.vault
    val vaultName = (view as? VaultView.Loaded)?.status?.vaultName ?: vaultSettings?.vaultName ?: "Argus"

    Column {
        SectionLabel("Passwords")
        Card {
            Column {
                when (val v = view) {
                    VaultView.Loading -> Note("Asking your PC…")
                    VaultView.Offline -> Note("Connect to your PC to see its Proton Pass sign-ins.")
                    VaultView.TooOld -> Note("Needs Argus 1.15 on the PC.")
                    is VaultView.Failed -> Note(v.why)
                    is VaultView.Loaded -> {
                        val s = v.status
                        StatusRow(s)

                        HorizontalDivider(color = J.hairline)
                        SubLabel("Always OK")
                        val sites = vaultSettings?.alwaysOk.orEmpty().filter { it.site.isNotBlank() }
                        if (sites.isEmpty()) {
                            Text("Nothing yet. Every sign-in asks first.", style = JType.small, modifier = Modifier.padding(bottom = 14.dp))
                        } else {
                            Column(Modifier.padding(bottom = 10.dp)) {
                                sites.forEach { a ->
                                    Row(
                                        Modifier.fillMaxWidth().heightIn(min = 36.dp).semantics(mergeDescendants = true) {},
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(a.site, style = JType.body, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                        Spacer(Modifier.width(12.dp))
                                        Text(Vault.alwaysOkScope(a), style = JType.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                            }
                        }

                        HorizontalDivider(color = J.hairline)
                        SubLabel("Recent sign-ins")
                        if (v.recent.isEmpty()) {
                            Text("None yet.", style = JType.small, modifier = Modifier.padding(bottom = 14.dp))
                        } else {
                            val now = System.currentTimeMillis()
                            Column(Modifier.padding(bottom = 6.dp)) {
                                v.recent.forEachIndexed { i, r ->
                                    if (i > 0) HorizontalDivider(color = J.hairline)
                                    Column(Modifier.fillMaxWidth().padding(vertical = 10.dp).semantics(mergeDescendants = true) {}) {
                                        Text(Vault.recentTitle(r), style = JType.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(
                                            Vault.recentLine(r, now),
                                            style = JType.small.copy(color = if (Vault.needsLook(r.outcome)) J.warm else J.textDim),
                                            modifier = Modifier.padding(top = 2.dp),
                                        )
                                    }
                                }
                            }
                        }

                        if (s.state == Vault.READY) {
                            HorizontalDivider(color = J.hairline)
                            Column(Modifier.padding(vertical = 16.dp)) {
                                SecondaryButton(
                                    if (locking) "Locking…" else "Lock now",
                                    {
                                        if (!locking) scope.launch {
                                            locking = true
                                            try {
                                                g.client.rpc(Methods.VAULT_LOCK, buildJsonObject {}, 30_000)
                                                load(refresh = false)
                                            } catch (e: Exception) {
                                                g.assistant.notice(if (Vault.isUnknownMethod(e)) "Needs Argus 1.15 on the PC." else "Couldn't lock it: ${e.message ?: "no answer"}")
                                            } finally {
                                                locking = false
                                            }
                                        }
                                    },
                                    enabled = !locking,
                                )
                                Text(Vault.lockNote(s, vaultSettings?.autoLockHours ?: 0.0), style = JType.caption, modifier = Modifier.padding(top = 10.dp))
                            }
                        }
                    }
                }
            }
        }
        Text(
            "Argus signs you in to sites on the PC with the logins saved there, or from your Proton Pass “$vaultName” vault. The AI never sees a password. Change these on the PC: Settings → Passwords.",
            style = JType.caption,
            modifier = Modifier.padding(top = 12.dp),
        )
    }
}

@Composable
private fun StatusRow(s: VaultStatus) {
    val color: Color = when (s.state) {
        Vault.READY -> J.success
        "error", "keyring" -> J.danger
        "not-installed", "unavailable" -> J.textDim
        else -> J.warm
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 16.dp).semantics(mergeDescendants = true) {}) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Proton Pass", style = JType.body, modifier = Modifier.weight(1f))
            Text(Vault.stateWord(s.state), style = JType.small.copy(color = color))
        }
        Text(Vault.statusLine(s), style = JType.small, modifier = Modifier.padding(top = 2.dp))
    }
}

@Composable
private fun SubLabel(text: String) {
    Text(text, style = JType.label, modifier = Modifier.padding(top = 14.dp, bottom = 6.dp))
}

@Composable
private fun Note(text: String) {
    Text(text, style = JType.small, modifier = Modifier.padding(vertical = 16.dp))
}
