package dev.jarvis.app.ui.settings

import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.NoticeApp
import dev.jarvis.app.net.NoticeSettings
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.tools.JarvisNotificationListener
import dev.jarvis.app.ui.components.Card
import dev.jarvis.app.ui.components.SectionLabel
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JType
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * "Speaking up": what the PC may tell you without being asked, and which phone apps the digest reads.
 * The settings live on the PC (settings.set); the app list is picked here because only the phone knows its apps.
 */
@Composable
fun NoticesSection(tick: Int) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    val settings by g.store.settings.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val connected = conn is ConnState.Connected
    val n = settings?.notices
    val access = remember(tick) { JarvisNotificationListener.isEnabled(ctx) }
    val recent = remember(tick, n?.apps) { JarvisNotificationListener.recentApps() }

    fun save(next: NoticeSettings) = scope.launch {
        runCatching {
            g.client.rpc(Methods.SETTINGS_SET, buildJsonObject { put("patch", buildJsonObject { put("notices", WireJson.encodeToJsonElement(NoticeSettings.serializer(), next)) }) })
        }
    }

    Column {
        SectionLabel("Speaking up")
        Card {
            Column {
                if (n == null) {
                    Text(
                        if (connected) "Your PC's Argus is too old for this. Update it first." else "Connect to your PC to change what Argus tells you.",
                        style = JType.caption,
                        modifier = Modifier.padding(vertical = 16.dp),
                    )
                    return@Column
                }
                if (!access) {
                    Column(Modifier.padding(vertical = 16.dp)) {
                        Text(
                            "Allow notification access so your PC can tell you about deliveries and, if you turn it on, texts and missed calls.",
                            style = JType.small.copy(color = J.warm),
                        )
                        SecondaryButton("Allow notification access", { openListenerSettings(ctx) }, Modifier.padding(top = 12.dp))
                    }
                    HorizontalDivider(color = J.hairline)
                }
                ToggleRow("When to leave", "A heads-up on the PC, or here when you're away, before events with an address.", n.leaveTime) { on ->
                    save(n.copy(leaveTime = on))
                }
                HorizontalDivider(color = J.hairline)
                ToggleRow("Deliveries", "“Your package was delivered”, from Amazon, UPS, FedEx and other delivery apps.", n.deliveries) { on ->
                    save(n.copy(deliveries = on))
                }
                HorizontalDivider(color = J.hairline)
                ToggleRow(
                    "Texts and missed calls",
                    if (n.apps.isEmpty()) "Pick the apps below first." else "From the apps below, grouped by person, while you're at the PC. Only names and counts; codes and banking never leave the phone.",
                    n.digest,
                ) { on -> if (!on || n.apps.isNotEmpty()) save(n.copy(digest = on)) }
                HorizontalDivider(color = J.hairline)
                // Coding agents (T3 Code on the PC): all of it, only one that's waiting for you, or nothing.
                Column(Modifier.padding(vertical = 16.dp)) {
                    Text("Coding agents", style = JType.body)
                    Text(
                        "When an agent on your PC finishes, stops with an error, or is waiting for you.",
                        style = JType.caption,
                        modifier = Modifier.padding(top = 2.dp, bottom = 12.dp),
                    )
                    val modes = listOf("all", "waiting", "off")
                    Segmented(listOf("All", "Needs me", "Off"), modes.indexOf(n.agents ?: "all").coerceAtLeast(0)) { i ->
                        save(n.copy(agents = modes[i]))
                    }
                }
                // Kinds of notice from the PC that can be switched off one by one (Settings.notices.quiet).
                listOf(
                    Triple("mail", "Email and meetings", "Mail that needs you, calendar clashes, a meeting someone moved or cancelled."),
                    Triple("watcher", "Watchers", "A price, a headline, a package or a flight you asked to be told about."),
                    Triple("money", "Money", "Bills coming due, unusual charges, a budget near its limit."),
                    Triple("system", "Your PC's health", "Low disk space, a failing drive, updates waiting on a restart."),
                    Triple("study", "Study", "One nudge in the evening when cards are due."),
                ).forEach { (id, title, sub) ->
                    HorizontalDivider(color = J.hairline)
                    ToggleRow(title, sub, id !in n.quiet) { on -> save(n.copy(quiet = if (on) n.quiet - id else n.quiet - id + id)) }
                }
            }
        }
        if (n != null) {
            val apps = (n.apps.map { it.pkg to it.name } + recent).distinctBy { it.first }
            Text(
                "Apps the digest may read" + if (apps.isEmpty()) ": an app shows up here after it posts a notification." else "",
                style = JType.caption,
                modifier = Modifier.padding(top = 16.dp, bottom = 8.dp),
            )
            if (apps.isNotEmpty()) {
                Card {
                    Column {
                        apps.forEachIndexed { i, (pkg, name) ->
                            if (i > 0) HorizontalDivider(color = J.hairline)
                            ToggleRow(name, null, n.apps.any { it.pkg == pkg }) { on ->
                                val list = if (on) n.apps + NoticeApp(pkg, name) else n.apps.filter { it.pkg != pkg }
                                save(n.copy(apps = list, digest = if (list.isEmpty()) false else n.digest))
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun openListenerSettings(ctx: android.content.Context) {
    val detail = Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
        .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, JarvisNotificationListener.component(ctx).flattenToString())
    for (i in listOf(detail, Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))) {
        try {
            ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (_: ActivityNotFoundException) {
        }
    }
}
