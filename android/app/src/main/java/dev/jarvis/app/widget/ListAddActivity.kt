package dev.jarvis.app.widget

import androidx.compose.material3.minimumInteractiveComponentSize
import dev.jarvis.app.ui.components.SecondaryButton
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.MainActivity
import dev.jarvis.app.graph
import dev.jarvis.app.ui.components.JMenu
import dev.jarvis.app.ui.components.JMenuItem
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.JarvisTheme

/**
 * The widget's +: one line to type an item into a list, over whatever was on screen. Works offline (the lists sync
 * when the PC is back, like the Lists screen). Remembers the list used last.
 */
class ListAddActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT), navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT))
        setContent {
            val prefs by graph.prefs.prefs.collectAsStateWithLifecycle()
            JarvisTheme(scene = prefs.scene, orb = prefs.orb) {
                QuickAdd(onDone = ::finish, onOpenLists = {
                    startActivity(Intent(this, MainActivity::class.java).setAction(MainActivity.ACTION_OPEN_LISTS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    finish()
                })
            }
        }
    }

    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) finish()
    }

    companion object {
        private const val PREFS = "widget"
        private const val KEY_LIST = "list"
        fun lastList(ctx: Context): String? = ctx.getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_LIST, null)
        fun rememberList(ctx: Context, id: String) = ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_LIST, id).apply()
    }
}

@Composable
private fun QuickAdd(onDone: () -> Unit, onOpenLists: () -> Unit) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val store = ctx.graph.lists
    val lists by store.lists.collectAsStateWithLifecycle(remember { dev.jarvis.app.lists.ListSync.view(store.state.value) })
    var chosen by rememberSaveable { mutableStateOf(ListAddActivity.lastList(ctx)) }
    val list = WidgetPlan.pickList(lists, chosen)
    var text by rememberSaveable { mutableStateOf("") }
    var menu by remember { mutableStateOf(false) }
    var added by remember { mutableStateOf<String?>(null) }
    val focus = remember { FocusRequester() }

    fun submit() {
        val l = list ?: return
        val t = text.trim()
        if (t.isEmpty()) return onDone()
        store.add(l.id, t)
        store.flushSoon()
        ListAddActivity.rememberList(ctx, l.id)
        added = "Added to ${l.name}"
        text = ""
    }

    Box(
        Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color.Black.copy(alpha = 0.35f))
            .clickable(remember { MutableInteractionSource() }, indication = null, onClick = onDone),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Column(
            Modifier.fillMaxWidth().clip(J.sheet).background(J.surface)
                .clickable(remember { MutableInteractionSource() }, indication = null) {}
                .navigationBarsPadding().imePadding()
                .padding(start = 20.dp, end = 20.dp, top = 18.dp, bottom = 16.dp),
        ) {
            if (list == null) {
                Text("You have no lists yet.", style = JType.body)
                Spacer(Modifier.padding(top = 6.dp))
                Text("Open lists", style = JType.body.copy(color = J.accent), modifier = Modifier.pressable(onOpenLists).padding(vertical = 8.dp))
                return@Column
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box {
                    Text(
                        (added ?: "Add to ${list.name}") + if (lists.size > 1) "  ▾" else "",
                        style = JType.label.copy(color = if (added != null) J.success else J.textQuiet),
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.pressable({ if (lists.size > 1) menu = true }).padding(vertical = 6.dp),
                    )
                    JMenu(menu, { menu = false }) {
                        for (l in lists) JMenuItem(l.name, JIcons.Check.takeIf { l.id == list.id } ?: JIcons.Plus, {
                            menu = false
                            chosen = l.id
                            added = null
                        }, color = if (l.id == list.id) J.accent else J.text)
                    }
                }
                Spacer(Modifier.weight(1f))
                SecondaryButton("Done", onDone)
            }
            Spacer(Modifier.padding(top = 6.dp))
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(J.r6)
                    .border(1.dp, J.lineControl, J.r6)
                    .padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(Modifier.weight(1f).padding(vertical = 13.dp)) {
                    if (text.isEmpty()) Text("Milk, batteries…", style = JType.body.copy(color = J.textQuiet), maxLines = 1)
                    BasicTextField(
                        value = text,
                        onValueChange = { text = it; if (it.isNotEmpty()) added = null },
                        textStyle = JType.body.copy(fontSize = 17.sp),
                        cursorBrush = SolidColor(J.accent),
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { submit() }),
                        modifier = Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = "Item for ${list.name}" },
                    )
                }
                Box(
                    Modifier.minimumInteractiveComponentSize().size(40.dp).clip(J.r6).background(if (text.isNotBlank()) J.accent else androidx.compose.ui.graphics.Color.Transparent).pressable(::submit),
                    contentAlignment = Alignment.Center,
                ) { Icon(JIcons.Plus, "Add", tint = if (text.isNotBlank()) J.onAccent else J.textQuiet, modifier = Modifier.size(20.dp)) }
            }
        }
    }
    LaunchedEffect(list != null) { if (list != null) runCatching { focus.requestFocus() } }
}
