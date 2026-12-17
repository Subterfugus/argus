package dev.jarvis.app.ui.settings

import dev.jarvis.app.ui.components.fadeEdges
import dev.jarvis.app.ui.chat.PageEdge
import dev.jarvis.app.ui.components.DangerButton
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.reminders.Backups
import android.Manifest
import android.app.Activity
import android.app.StatusBarManager
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import dev.jarvis.app.R
import dev.jarvis.app.assist.AskJarvisTileService
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.BuildConfig
import dev.jarvis.app.data.ReplyVoice
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.PROTOCOL_VERSION
import dev.jarvis.app.net.PinnedTrustManager
import dev.jarvis.app.service.ConnectionService
import dev.jarvis.app.tools.Dnd
import dev.jarvis.app.tools.JarvisNotificationListener
import dev.jarvis.app.tools.LocationAccess
import dev.jarvis.app.tools.PhoneLocation
import dev.jarvis.app.ui.chat.Page
import dev.jarvis.app.ui.chat.PageHead
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import dev.jarvis.app.ui.components.Card
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.SectionLabel
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.connColor
import dev.jarvis.app.net.ConnStatus
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.sceneBackdrop

@Composable
fun SettingsScreen(onBack: () -> Unit, onPair: () -> Unit, onGuide: () -> Unit = {}) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val conn by g.client.state.collectAsStateWithLifecycle()
    val pairing by g.secure.pairing.collectAsStateWithLifecycle()
    val prefs by g.prefs.prefs.collectAsStateWithLifecycle()
    val welcome by g.client.welcome.collectAsStateWithLifecycle()
    val serviceRunning by ConnectionService.running.collectAsStateWithLifecycle()

    // Re-evaluate grants whenever we come back from a system settings page.
    var tick by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { tick++ }

    Page {
        PageHead("Settings", onBack)
        val scroll = rememberScrollState()
        Column(
            // Rows fade out under the title instead of being cut off there.
            Modifier.fillMaxSize().fadeEdges(top = scroll.value > 0).verticalScroll(scroll).navigationBarsPadding().padding(horizontal = PageEdge).padding(bottom = 40.dp),
            verticalArrangement = Arrangement.spacedBy(32.dp),
        ) {
            // ── Guide: how everything works (the PC's user manual) ──
            Card {
                NavRow(JIcons.Book, "Guide", "How everything in Argus works", onClick = onGuide)
                Hairline()
            }

            // ── Connection ──
            Column {
                SectionLabel("Connection")
                Card {
                    Column {
                        Column(Modifier.padding(vertical = 16.dp)) {
                            Text(pairing?.desktopName ?: "No PC paired", style = JType.body.copy(fontWeight = FontWeight.Medium))
                            Text(
                                connDetail(conn),
                                style = JType.small.copy(color = if (conn is ConnState.Connected) J.success else if (conn is ConnState.Connecting) J.text else J.textDim),
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }
                        pairing?.let { p ->
                            HorizontalDivider(color = J.hairline)
                            Column(Modifier.padding(vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                KeyValue("Hosts", p.hosts.joinToString(", "))
                                KeyValue("Port", p.port.toString())
                                KeyValue("Certificate", PinnedTrustManager.pretty(p.fp))
                                welcome?.coreVersion?.takeIf { it.isNotBlank() && conn is ConnState.Connected }?.let { KeyValue("Core", it) }
                            }
                        }
                        Row(Modifier.padding(top = 4.dp, bottom = 16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (pairing == null) {
                                PrimaryButton("Pair with your PC", onPair, Modifier.weight(1f))
                            } else {
                                SecondaryButton("Reconnect", { g.client.reconnectNow() }, Modifier.weight(1f))
                                SecondaryButton("Re-pair", onPair, Modifier.weight(1f))
                            }
                        }
                        if (pairing != null) {
                            DangerButton("Forget this PC", { g.secure.clearPairing() }, Modifier.padding(bottom = 16.dp))
                        }
                    }
                }
                Spacer(Modifier.height(16.dp))
                Card {
                    ToggleRow(
                        "Stay connected in the background",
                        if (serviceRunning) "Your PC can reach this phone any time — run phone actions and send reminders." else "Only connected while Argus is open.",
                        prefs.persistentConnection,
                    ) { on ->
                        g.prefs.update { it.copy(persistentConnection = on) }
                        ConnectionService.sync(ctx)
                    }
                }
            }

            dev.jarvis.app.ui.chat.OutboxReview()

            // ── Voice ──
            Column {
                SectionLabel("Voice")
                Card {
                    Column {
                        Column(Modifier.padding(vertical = 16.dp)) {
                            Text("Reply voice", style = JType.body)
                            Spacer(Modifier.height(12.dp))
                            Segmented(
                                options = listOf("Argus (PC)", "On-device"),
                                selected = if (prefs.replyVoice == ReplyVoice.CORE) 0 else 1,
                            ) { i -> g.prefs.update { it.copy(replyVoice = if (i == 0) ReplyVoice.CORE else ReplyVoice.DEVICE) } }
                            Spacer(Modifier.height(10.dp))
                            Text(
                                if (prefs.replyVoice == ReplyVoice.CORE) "The same voice as your desktop. Falls back to the phone's voice when the PC is offline."
                                else "Android's British English voice, fully on the phone.",
                                style = JType.caption,
                            )
                        }
                        HorizontalDivider(color = J.hairline)
                        ToggleRow("Speak replies", "Read answers aloud when you ask by voice.", prefs.speakReplies) { on ->
                            g.prefs.update { it.copy(speakReplies = on) }
                        }
                        HorizontalDivider(color = J.hairline)
                        ToggleRow("Headset mic", "Listen through a connected Bluetooth headset or car kit.", prefs.headsetMic) { on ->
                            g.prefs.update { it.copy(headsetMic = on) }
                        }
                        HorizontalDivider(color = J.hairline)
                        AlwaysOnRow()
                        HorizontalDivider(color = J.hairline)
                        NavRow(JIcons.Speaker, "Test voice", null) { g.assistant.testVoice() }
                        HorizontalDivider(color = J.hairline)
                        ToggleRow("Haptics", "Subtle feedback when listening starts and replies land.", prefs.haptics) { on ->
                            g.prefs.update { it.copy(haptics = on) }
                        }
                    }
                }
            }

            // ── Assistant ──
            Column {
                SectionLabel("Assistant")
                Card {
                    val isAssistant = remember(tick) { ctx.getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true }
                    NavRow(
                        JIcons.Sparkle,
                        "Default digital assistant",
                        if (isAssistant) "Argus opens from the side key and corner swipe." else "Make Argus open from the side key and corner swipe.",
                        status = isAssistant,
                    ) { openAny(ctx, Intent(Settings.ACTION_VOICE_INPUT_SETTINGS), Intent("android.settings.MANAGE_DEFAULT_APPS_SETTINGS")) }
                    HorizontalDivider(color = J.hairline)
                    ToggleRow(
                        "Use on the lock screen",
                        "Lights, alarms, timers, reminders and the weather work while locked. Anything else waits for you to unlock.",
                        prefs.lockScreenAsk,
                    ) { on -> g.prefs.update { it.copy(lockScreenAsk = on) } }
                }
            }

            // ── Speaking up (the PC's notice engine) ──
            NoticesSection(tick)

            // ── Passwords (Proton Pass on the PC; read-only here) ──
            PasswordsSection(tick)

            // ── Permissions ──
            Column {
                SectionLabel("Permissions")
                PermissionsChecklist(tick)
                Spacer(Modifier.height(14.dp))
                SummonCard(prefs.tileAdded)
            }

            // ── About ──
            Column {
                SectionLabel("About")
                Card {
                    Column(Modifier.padding(vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        KeyValue("Version", BuildConfig.VERSION_NAME)
                        KeyValue("Protocol", "v$PROTOCOL_VERSION")
                        KeyValue("Device ID", g.prefs.deviceId.take(8))
                        Spacer(Modifier.height(6.dp))
                        Text("Local-first: your conversations live on your PC. The phone keeps only its pairing, encrypted with the Android Keystore.", style = JType.caption)
                        Text("Newsreader by Production Type and IBM Plex Mono by IBM, SIL Open Font License 1.1.", style = JType.caption)
                    }
                }
            }
        }
    }
}

/** Ways to summon Argus while Google stays the default assistant (it runs the user's lights). */
@Composable
private fun SummonCard(tileAdded: Boolean) {
    val ctx = LocalContext.current
    val g = ctx.graph
    Card {
        Column {
            Column(Modifier.padding(top = 16.dp, bottom = 12.dp)) {
                Text("Open Argus without changing your assistant", style = JType.body)
                Spacer(Modifier.height(2.dp))
                Text("Google stays your default assistant, so Google Home keeps working.", style = JType.caption.copy(color = J.textDim))
            }
            HorizontalDivider(color = J.hairline)
            NavRow(JIcons.Phone, "Side button", "Settings › Advanced features › Side button › Double press › Open app › Ask Argus. It starts listening at once.") {
                // "Ask Argus" only appears in Samsung's app list once its launcher entry is on.
                runCatching {
                    ctx.packageManager.setComponentEnabledSetting(
                        android.content.ComponentName(ctx, "dev.jarvis.app.AskJarvisLauncher"),
                        android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                        android.content.pm.PackageManager.DONT_KILL_APP,
                    )
                }
                openAny(ctx, Intent(Settings.ACTION_SETTINGS))
            }
            HorizontalDivider(color = J.hairline)
            NavRow(
                JIcons.Grid,
                "Quick Settings tile",
                if (tileAdded) "Ask Argus is in your quick panel." else "Add Ask Argus to the panel you swipe down.",
                status = tileAdded.takeIf { it },
            ) { requestTile(ctx) { added -> if (added) g.prefs.update { it.copy(tileAdded = true) } } }
            HorizontalDivider(color = J.hairline)
            NavRow(JIcons.Mic, "Talk to Argus shortcut", "Long-press the Argus icon, or tap to add it to your home screen.") {
                val sm = ctx.getSystemService(ShortcutManager::class.java)
                if (sm?.isRequestPinShortcutSupported == true) {
                    runCatching { sm.requestPinShortcut(ShortcutInfo.Builder(ctx, "ask").build(), null) }
                        .onFailure { g.assistant.notice("Long-press the Argus icon to find Talk to Argus.") }
                } else {
                    g.assistant.notice("Long-press the Argus icon to find Talk to Argus.")
                }
            }
            HorizontalDivider(color = J.hairline)
            NavRow(JIcons.Layers, "Home screen widget", "What's next, a mic and a quick add to a list. Tap to put it on your home screen.") {
                // One UI's own "Add to Home screen" dialog, instead of hunting through its widget picker.
                val awm = ctx.getSystemService(android.appwidget.AppWidgetManager::class.java)
                val asked = awm?.isRequestPinAppWidgetSupported == true &&
                    runCatching { awm.requestPinAppWidget(ComponentName(ctx, dev.jarvis.app.widget.HomeWidget::class.java), null, null) }.getOrDefault(false)
                if (!asked) g.assistant.notice("Long-press your home screen, tap Widgets and pick Argus.")
            }
        }
    }
}

private fun requestTile(ctx: Context, onResult: (Boolean) -> Unit) {
    if (Build.VERSION.SDK_INT < 33) {
        ctx.graph.assistant.notice("Swipe down twice, tap the pencil and drag Ask Argus in.")
        return
    }
    val sbm = ctx.getSystemService(StatusBarManager::class.java) ?: return
    runCatching {
        sbm.requestAddTileService(
            ComponentName(ctx, AskJarvisTileService::class.java),
            ctx.getString(R.string.tile_label),
            Icon.createWithResource(ctx, R.drawable.ic_tile),
            ctx.mainExecutor,
        ) { result ->
            onResult(
                result == StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED ||
                    result == StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED,
            )
        }
    }.onFailure { ctx.graph.assistant.notice("Swipe down twice, tap the pencil and drag Ask Argus in.") }
}

@Composable
private fun connDetail(s: ConnState): String =
    ConnStatus.detail(s, System.currentTimeMillis(), android.text.format.DateFormat.is24HourFormat(LocalContext.current))

@Composable
private fun KeyValue(k: String, v: String) {
    Row(Modifier.semantics(mergeDescendants = true) {}) {
        Text(k, style = JType.small.copy(color = J.textQuiet), modifier = Modifier.widthIn(min = 96.dp).padding(end = 12.dp))
        Text(v, style = JType.mono.copy(color = J.textDim), maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun ToggleRow(title: String, subtitle: String?, checked: Boolean, onChange: (Boolean) -> Unit) {
    // One TalkBack stop that reads as a switch (title, subtitle, on/off), not a row plus a separate switch.
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .toggleable(checked, role = Role.Switch, onValueChange = onChange)
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = JType.body)
            subtitle?.let { Text(it, style = JType.caption.copy(color = J.textDim), modifier = Modifier.padding(top = 2.dp)) }
        }
        Spacer(Modifier.width(12.dp))
        Switch(
            checked, null,
            colors = SwitchDefaults.colors(
                checkedThumbColor = J.onAccent, checkedTrackColor = J.accent, checkedBorderColor = J.accent,
                uncheckedThumbColor = J.textDim, uncheckedTrackColor = androidx.compose.ui.graphics.Color.Transparent, uncheckedBorderColor = J.lineControl,
            ),
        )
    }
}

@Composable
private fun NavRow(icon: ImageVector, title: String, subtitle: String?, status: Boolean? = null, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).pressable(onClick).padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = J.textDim, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(title, style = JType.body)
            subtitle?.let { Text(it, style = JType.caption.copy(color = J.textDim), modifier = Modifier.padding(top = 2.dp)) }
        }
        Spacer(Modifier.width(10.dp))
        when (status) {
            true -> Icon(JIcons.Check, "Enabled", tint = J.success, modifier = Modifier.size(18.dp))
            else -> Icon(JIcons.ChevronRight, null, tint = J.textQuiet, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
internal fun Segmented(options: List<String>, selected: Int, onSelect: (Int) -> Unit) {
    Row(
        Modifier.fillMaxWidth().selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        options.forEachIndexed { i, label ->
            val sel = i == selected
            Box(
                Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clip(J.r6)
                    .border(if (sel) 1.5.dp else 1.dp, if (sel) J.accent else J.lineControl, J.r6)
                    .selectable(sel, role = Role.RadioButton, onClick = { onSelect(i) }),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, style = JType.small.copy(color = if (sel) J.text else J.textDim, fontWeight = if (sel) FontWeight.Medium else FontWeight.Normal), textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = 6.dp, vertical = 8.dp))
            }
        }
    }
}

private fun openAny(ctx: Context, vararg intents: Intent) {
    for (i in intents) {
        try {
            ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (_: ActivityNotFoundException) {
        } catch (_: SecurityException) {
        }
    }
    ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

private data class PermItem(
    val icon: ImageVector,
    val title: String,
    val why: String,
    val granted: (Context) -> Boolean,
    val runtime: Array<String>? = null,
    val settings: ((Context) -> Array<Intent>)? = null,
    val isLocation: Boolean = false,
    /** Not part of "Grant all". */
    val alone: Boolean = false,
)

private fun has(ctx: Context, p: String) = ctx.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

private fun openAppSettings(ctx: Context) =
    openAny(ctx, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null)))

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private val PERMISSIONS = listOf(
    PermItem(JIcons.Mic, "Microphone", "Talk to Argus.", { has(it, Manifest.permission.RECORD_AUDIO) }, arrayOf(Manifest.permission.RECORD_AUDIO)),
    PermItem(JIcons.Contact, "Contacts", "Find people by name for calls and texts.", { has(it, Manifest.permission.READ_CONTACTS) }, arrayOf(Manifest.permission.READ_CONTACTS)),
    PermItem(JIcons.Handset, "Phone calls", "Place calls directly instead of opening the dialer.", { has(it, Manifest.permission.CALL_PHONE) }, arrayOf(Manifest.permission.CALL_PHONE)),
    PermItem(
        JIcons.PhoneOff, "Call status & hang up", "For calls Argus makes for you: see when the call connects or ends, and hang it up.",
        { has(it, Manifest.permission.READ_PHONE_STATE) && has(it, Manifest.permission.ANSWER_PHONE_CALLS) },
        arrayOf(Manifest.permission.READ_PHONE_STATE, Manifest.permission.ANSWER_PHONE_CALLS),
    ),
    PermItem(
        JIcons.Bluetooth, "Nearby devices", "For calls Argus makes for you: check the call's audio goes to your PC over Bluetooth.",
        { has(it, Manifest.permission.BLUETOOTH_CONNECT) }, arrayOf(Manifest.permission.BLUETOOTH_CONNECT),
    ),
    PermItem(JIcons.Chats, "SMS", "Send texts you approve, without opening Messages.", { has(it, Manifest.permission.SEND_SMS) }, arrayOf(Manifest.permission.SEND_SMS)),
    PermItem(JIcons.Chats, "Read texts", "Answer “what did Mom say?”. Read only when you ask.", { has(it, Manifest.permission.READ_SMS) }, arrayOf(Manifest.permission.READ_SMS)),
    PermItem(JIcons.Bell, "Notifications", "Reminders and timers from your PC.", { has(it, Manifest.permission.POST_NOTIFICATIONS) }, arrayOf(Manifest.permission.POST_NOTIFICATIONS)),
    PermItem(JIcons.AlarmClock, "Alarms & reminders", "Reminders go off on time when your PC is off.", { Backups.canExact(it) }, settings = { c ->
        arrayOf(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${c.packageName}")))
    }),
    PermItem(JIcons.Info, "Notification access", "Answer “what did I miss?” and tell your PC about deliveries (and texts, if you pick apps).", { JarvisNotificationListener.isEnabled(it) }, settings = { c ->
        arrayOf(
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, JarvisNotificationListener.component(c).flattenToString()),
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS),
        )
    }),
    PermItem(JIcons.Shield, "Do Not Disturb access", "Turn Do Not Disturb on and off.", { Dnd.hasAccess(it) }, settings = {
        arrayOf(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
    }),
    PermItem(JIcons.Bolt, "Unrestricted battery", "Stay reachable from your PC in the background.", {
        it.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(it.packageName)
    }, settings = { c ->
        @Suppress("BatteryLife")
        arrayOf(
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${c.packageName}")),
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
        )
    }),
    PermItem(JIcons.Layers, "Display over other apps", "So Argus can open apps, set alarms and start calls while it's closed.", {
        Settings.canDrawOverlays(it) || it.getSystemService(RoleManager::class.java)?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true
    }, settings = { c ->
        arrayOf(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${c.packageName}")))
    }),
    // FINE + COARSE together: Android 12+ shows the Precise / Approximate choice; asking again later upgrades to precise.
    PermItem(
        JIcons.Locate, "Location", "“Where am I?” and directions. Choose “Precise” for street-level accuracy.",
        { PhoneLocation.access(it) == LocationAccess.PRECISE },
        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
        isLocation = true,
    ),
    // Asked on its own (Android ignores it in a batch, and only after Location is allowed): it opens the page
    // with "Allow all the time".
    PermItem(
        JIcons.MapPin, "Location all the time", "Place reminders (“when I get home”) go off with Argus closed. Pick “Allow all the time”.",
        { has(it, Manifest.permission.ACCESS_BACKGROUND_LOCATION) },
        arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION),
        alone = true,
    ),
)

@Composable
private fun PermissionsChecklist(tick: Int) {
    val ctx = LocalContext.current
    var localTick by remember { mutableIntStateOf(0) }
    val activity = remember(ctx) { ctx.findActivity() }
    var askedAt by remember { mutableLongStateOf(0L) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        localTick++
        ConnectionService.upgrade(ctx)
        // Answered instantly with no dialog: Android won't ask (denied twice, or SMS hidden behind
        // "restricted settings" for apps not from the Play Store). Open the app's page instead of doing nothing.
        val refused = result.filterValues { !it }.keys
        val silent = SystemClock.elapsedRealtime() - askedAt < 600 &&
            refused.any { activity?.shouldShowRequestPermissionRationale(it) != true }
        if (refused.isNotEmpty() && silent) {
            val hint = if (Manifest.permission.ACCESS_BACKGROUND_LOCATION in refused) {
                "Allow Location first. Then open Permissions → Location → Allow all the time."
            } else if (Manifest.permission.SEND_SMS in refused || Manifest.permission.READ_SMS in refused) {
                "Android didn't ask. Open Permissions → SMS → Allow. If it's greyed out, tap ⋮ at the top right → Allow restricted settings first."
            } else {
                "Android didn't ask. Allow it under Permissions here."
            }
            Toast.makeText(ctx, hint, Toast.LENGTH_LONG).show()
            openAppSettings(ctx)
        }
    }
    // Set once Android stops showing the location dialog (denied twice): the button then opens app settings.
    var locationBlocked by remember { mutableStateOf(false) }
    var locationAskedAt by remember { mutableLongStateOf(0L) }
    val locationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        localTick++
        ConnectionService.upgrade(ctx)
        val precise = PhoneLocation.access(ctx) == LocationAccess.PRECISE
        val canAskAgain = activity?.shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_FINE_LOCATION) == true
        if (!precise && !canAskAgain) {
            locationBlocked = true
            // Answered instantly = no dialog was shown at all, so go straight to the app's permission page.
            if (SystemClock.elapsedRealtime() - locationAskedAt < 600) openAppSettings(ctx)
        }
    }
    val states = remember(tick, localTick) { PERMISSIONS.map { it.granted(ctx) } }
    val locationAccess = remember(tick, localTick) { PhoneLocation.access(ctx) }
    val grantedCount = states.count { it }
    Card {
        Column {
            Row(Modifier.padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("$grantedCount of ${PERMISSIONS.size} enabled", style = JType.small, modifier = Modifier.weight(1f))
                if (grantedCount < PERMISSIONS.size) {
                    SecondaryButton("Grant all", {
                        askedAt = SystemClock.elapsedRealtime()
                        launcher.launch(PERMISSIONS.filterIndexed { i, p -> !states[i] && p.runtime != null && !p.alone }.flatMap { it.runtime!!.toList() }.toTypedArray())
                    })
                }
            }
            PERMISSIONS.forEachIndexed { i, p ->
                HorizontalDivider(color = J.hairline)
                val granted = states[i]
                Row(
                    Modifier.fillMaxWidth().pressable({
                        when {
                            granted -> openAppSettings(ctx)
                            p.isLocation && locationBlocked -> openAppSettings(ctx)
                            p.isLocation -> {
                                locationAskedAt = SystemClock.elapsedRealtime()
                                locationLauncher.launch(p.runtime!!)
                            }
                            p.runtime != null -> {
                                askedAt = SystemClock.elapsedRealtime()
                                launcher.launch(p.runtime)
                            }
                            p.settings != null -> openAny(ctx, *p.settings.invoke(ctx))
                        }
                    }).heightIn(min = 56.dp).padding(vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(p.icon, null, tint = J.textDim, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(14.dp))
                    Column(Modifier.weight(1f)) {
                        Text(p.title, style = JType.body)
                        Text(p.why, style = JType.caption.copy(color = J.textDim))
                        // The location status sits with the words, so the button beside them keeps one line at large font sizes.
                        if (p.isLocation && locationAccess != LocationAccess.OFF) {
                            Text(
                                if (locationAccess == LocationAccess.PRECISE) "Precise" else "Approximate only",
                                style = JType.caption.copy(color = if (locationAccess == LocationAccess.PRECISE) J.success else J.text),
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }
                    }
                    Spacer(Modifier.width(10.dp))
                    if (p.isLocation && locationAccess != LocationAccess.PRECISE) {
                        Text(
                            when {
                                locationBlocked -> "Open settings"
                                locationAccess == LocationAccess.APPROXIMATE -> "Make precise"
                                else -> "Grant"
                            },
                            style = JType.small.copy(color = J.text, fontWeight = FontWeight.Medium),
                            maxLines = 1,
                            modifier = Modifier.clip(J.r6).border(1.dp, J.lineControl, J.r6).padding(horizontal = 12.dp, vertical = 7.dp),
                        )
                    } else if (granted) {
                        Icon(JIcons.Check, "Granted", tint = J.success, modifier = Modifier.size(18.dp))
                    } else {
                        Text(
                            "Grant",
                            style = JType.small.copy(color = J.text, fontWeight = FontWeight.Medium),
                            modifier = Modifier.clip(J.r6).border(1.dp, J.lineControl, J.r6).padding(horizontal = 12.dp, vertical = 7.dp),
                        )
                    }
                }
            }
        }
    }
}
