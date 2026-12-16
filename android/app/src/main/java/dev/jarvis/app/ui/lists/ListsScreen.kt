package dev.jarvis.app.ui.lists

import dev.jarvis.app.ui.components.fadeEdges
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.drawBehind
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.shape.RoundedCornerShape
import dev.jarvis.app.ui.chat.PageEdge
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.SecondaryButton
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.foundation.gestures.animateScrollBy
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
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.assistant.Haptic
import dev.jarvis.app.graph
import dev.jarvis.app.lists.ListSync
import dev.jarvis.app.lists.ListsState
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem
import dev.jarvis.app.ui.chat.EmptyState
import dev.jarvis.app.ui.chat.Page
import dev.jarvis.app.ui.chat.PageHead
import dev.jarvis.app.ui.components.StatusDot
import dev.jarvis.app.ui.components.haptic
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import java.text.DateFormat
import java.util.Date

/** What the bar at the bottom is doing. */
private sealed interface Bar {
    data object Add : Bar
    data object NewList : Bar
    data class Edit(val itemId: String, val original: String) : Bar
}

/**
 * The lists, from the phone's saved copy: tabs and the add bar at the bottom (thumb reach), whole rows tick.
 * Works the same with the PC out of reach; changes go to the PC when it's back.
 */
@Composable
fun ListsScreen(onBack: () -> Unit) {
    val g = LocalContext.current.graph
    val view = LocalView.current
    val lists by g.lists.lists.collectAsStateWithLifecycle()
    val state by g.lists.state.collectAsStateWithLifecycle()
    val syncing by g.lists.syncing.collectAsStateWithLifecycle()
    val testOffline by g.lists.testOfflineFlow.collectAsStateWithLifecycle()
    val conn by g.client.state.collectAsStateWithLifecycle()
    val online = conn is ConnState.Connected && !testOffline
    val pcHasLists by g.lists.pcHasLists.collectAsStateWithLifecycle()
    val pcName = (conn as? ConnState.Connected)?.desktopName

    // Tabs keep their places while items are ticked (the PC orders lists by last change).
    val tabs = remember(lists) { lists.sortedWith(compareBy<UserList> { ListSync.isLocal(it.id) }.thenBy { it.createdAt }) }
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedName by rememberSaveable { mutableStateOf<String?>(null) }
    // A list made on the phone gets the PC's id once it syncs: follow it by name.
    val current = tabs.firstOrNull { it.id == selectedId }
        ?: selectedName?.let { n -> tabs.firstOrNull { it.name.equals(n, ignoreCase = true) } }
        ?: lists.firstOrNull()
    LaunchedEffect(current?.id) {
        selectedId = current?.id
        selectedName = current?.name
    }

    var bar by remember { mutableStateOf<Bar>(Bar.Add) }
    var input by rememberSaveable { mutableStateOf("") }
    val focus = remember { FocusRequester() }
    val pending = remember(state.ops) { state.ops.mapNotNullTo(HashSet()) { it.itemId } }
    // What was just added from the bar: the list brings it into view (see Items).
    var justAdded by remember { mutableStateOf<String?>(null) }

    fun submit() {
        val text = input.trim()
        // No list yet: the bar names the first one.
        val b = if (bar == Bar.Add && current == null) Bar.NewList else bar
        when (b) {
            Bar.Add -> {
                val l = current ?: return
                if (text.isEmpty()) return
                if (g.lists.add(l.id, text)) {
                    view.haptic(Haptic.TICK)
                    justAdded = text
                } else g.assistant.notice("Already on ${l.name}.")
                input = ""
            }
            Bar.NewList -> {
                if (text.isEmpty()) return
                g.lists.create(text)?.let { id ->
                    selectedId = id
                    selectedName = text
                }
                input = ""
                bar = Bar.Add
            }
            is Bar.Edit -> {
                val l = current
                val id = l?.items?.firstOrNull { it.id == b.itemId }?.id ?: l?.items?.firstOrNull { it.text == b.original }?.id
                if (l != null && id != null && text.isNotEmpty() && text != b.original) g.lists.edit(l.id, id, text)
                input = ""
                bar = Bar.Add
            }
        }
    }

    // Editing an item or naming a list: Back cancels that first (as a sheet would close), then leaves.
    androidx.activity.compose.BackHandler(enabled = bar != Bar.Add) {
        bar = Bar.Add
        input = ""
    }

    Page(Modifier.imePadding()) {
        PageHead("Lists", onBack)
        SyncLine(online, pcHasLists, syncing, state, pcName)

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                current == null && online && pcHasLists == false -> EmptyState("No lists yet", "Name one below. They stay on this phone until Argus on ${pcName ?: "your PC"} is updated.")
                current == null && !state.loaded -> EmptyState("No lists on this phone yet", "They're saved here once the phone has reached your PC, and then work without it.")
                current == null -> EmptyState("No lists yet", "Name one below, or just ask: “Add milk to my shopping list.”")
                else -> Items(
                    current,
                    pending,
                    justAdded,
                    onToggle = { item ->
                        view.haptic(Haptic.TICK)
                        g.lists.setDone(current.id, item.id, !item.done)
                    },
                    onEdit = { item ->
                        bar = Bar.Edit(item.id, item.text)
                        input = item.text
                        runCatching { focus.requestFocus() }
                    },
                    onClearDone = {
                        view.haptic(Haptic.TICK)
                        g.lists.clearDone(current.id)
                    },
                )
            }
        }

        Dock(
            tabs = tabs,
            current = current,
            onSelect = {
                selectedId = it.id
                selectedName = it.name
                if (bar !is Bar.Add) {
                    bar = Bar.Add
                    input = ""
                }
            },
            onNewList = {
                bar = Bar.NewList
                input = ""
                runCatching { focus.requestFocus() }
            },
            bar = bar,
            input = input,
            onInput = { input = it },
            onSubmit = ::submit,
            onCancel = {
                bar = Bar.Add
                input = ""
            },
            onRemove = {
                val b = bar as? Bar.Edit
                val l = current
                if (b != null && l != null) {
                    view.haptic(Haptic.TICK)
                    g.lists.remove(l.id, b.itemId)
                }
                bar = Bar.Add
                input = ""
            },
            focus = focus,
        )
    }
}

@Composable
private fun SyncLine(online: Boolean, pcHasLists: Boolean?, syncing: Boolean, state: ListsState, pcName: String?) {
    val n = state.ops.size
    val changes = if (n == 1) "1 change" else "$n changes"
    val (color, text) = when {
        online && pcHasLists == false -> J.warm to "On this phone only · PC needs an update"
        online && (syncing || n > 0) -> J.accent to "Syncing $changes…"
        online && pcHasLists == true -> J.accent to "Up to date with ${pcName ?: "your PC"}"
        online -> J.accent to "Checking ${pcName ?: "your PC"}…"
        n > 0 -> J.warm to "Offline · $changes saved on this phone"
        state.syncedAt > 0 -> J.textQuiet to "Offline · saved copy from ${since(state.syncedAt)}"
        else -> J.textQuiet to "Offline"
    }
    Text(
        text,
        style = JType.caption.copy(color = if (color == J.warm) J.warm else J.textQuiet),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.padding(start = PageEdge, end = PageEdge, top = 0.dp, bottom = 8.dp),
    )
}

private fun since(at: Long): String {
    val d = Date(at)
    val today = DateFormat.getDateInstance(DateFormat.SHORT).format(Date())
    val day = DateFormat.getDateInstance(DateFormat.SHORT).format(d)
    val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(d)
    return if (day == today) time else "$day $time"
}

@Composable
private fun Items(
    list: UserList,
    pending: Set<String>,
    justAdded: String?,
    onToggle: (UserListItem) -> Unit,
    onEdit: (UserListItem) -> Unit,
    onClearDone: () -> Unit,
) {
    val open = list.items.filter { !it.done }
    val done = list.items.filter { it.done }
    val scroll = rememberLazyListState()
    // Something added from the bar lands at the end of the open items, often below the fold with the keyboard up: bring
    // it into view so they see it went in. Items arriving from the PC don't move the list.
    var seen by remember(list.id) { mutableStateOf(open.map { it.id }.toSet()) }
    LaunchedEffect(list.id, open.map { it.id }) {
        val fresh = open.indexOfFirst { it.id !in seen && it.text.equals(justAdded, ignoreCase = true) }
        seen = open.map { it.id }.toSet()
        if (fresh < 0) return@LaunchedEffect
        val index = fresh + if (list.items.isEmpty()) 1 else 0
        val info = scroll.layoutInfo
        val last = info.visibleItemsInfo.lastOrNull() ?: return@LaunchedEffect
        val row = info.visibleItemsInfo.firstOrNull { it.index == index }
        val h = row?.size ?: last.size
        val top = row?.offset ?: (last.offset + last.size + (index - last.index - 1).coerceAtLeast(0) * h)
        val below = top + h - (info.viewportEndOffset - info.afterContentPadding)
        if (below > 0) scroll.animateScrollBy(below.toFloat())
    }
    LazyColumn(
        state = scroll,
        contentPadding = PaddingValues(top = 0.dp, bottom = 16.dp),
        modifier = Modifier.fadeEdges(top = scroll.canScrollBackward, bottom = scroll.canScrollForward),
    ) {
        if (list.items.isEmpty()) {
            item(key = "empty") {
                Text("Nothing on ${list.name}.", style = JType.small, modifier = Modifier.padding(horizontal = PageEdge, vertical = 18.dp).animateItem())
            }
        }
        items(open, key = { it.id }) { ItemRow(it, it.id in pending, onToggle, onEdit, Modifier.animateItem()) }
        if (done.isNotEmpty()) {
            item(key = "done-head") {
                Row(
                    Modifier.fillMaxWidth().padding(start = PageEdge, end = PageEdge, top = if (open.isEmpty()) 4.dp else 24.dp, bottom = 4.dp).animateItem(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Done", style = JType.section)
                    Spacer(Modifier.width(8.dp))
                    Text("${done.size}", style = JType.caption)
                    Spacer(Modifier.weight(1f))
                    SecondaryButton("Clear done", onClearDone, icon = JIcons.Trash)
                }
            }
            items(done, key = { it.id }) { ItemRow(it, it.id in pending, onToggle, onEdit, Modifier.animateItem()) }
        }
    }
}

@Composable
private fun ItemRow(item: UserListItem, pending: Boolean, onToggle: (UserListItem) -> Unit, onEdit: (UserListItem) -> Unit, modifier: Modifier = Modifier) {
    val box by animateColorAsState(if (item.done) J.accent else J.accent.copy(alpha = 0f), J.fast(), label = "box")
    Column(modifier.fillMaxWidth()) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .pressable({ onToggle(item) }, role = Role.Checkbox)
            .semantics(mergeDescendants = true) {
                toggleableState = if (item.done) ToggleableState.On else ToggleableState.Off
                if (pending) stateDescription = if (item.done) "Done, not on your PC yet" else "Not on your PC yet"
            }
            .padding(start = PageEdge, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(22.dp)
                .clip(RoundedCornerShape(4.dp))
                .background(box)
                .border(1.5.dp, if (item.done) J.accent else J.lineControl, RoundedCornerShape(4.dp)),
            contentAlignment = Alignment.Center,
        ) {
            if (item.done) Icon(JIcons.Check, null, tint = J.onAccent, modifier = Modifier.size(15.dp))
        }
        Spacer(Modifier.width(14.dp))
        Text(
            item.text,
            style = JType.body.copy(
                fontSize = 17.sp,
                color = if (item.done) J.textQuiet else J.text,
                textDecoration = if (item.done) TextDecoration.LineThrough else null,
            ),
            modifier = Modifier.weight(1f).padding(vertical = 14.dp),
        )
        // Not on the PC yet: a hollow ring until it syncs.
        if (pending) {
            Box(Modifier.padding(start = 8.dp).size(7.dp).clip(CircleShape).border(1.2.dp, J.warm.copy(alpha = 0.8f), CircleShape))
        }
        Box(
            Modifier
                .size(52.dp)
                .clip(J.r6)
                .pressable({ onEdit(item) })
                .semantics { contentDescription = "Edit ${item.text}" },
            contentAlignment = Alignment.Center,
        ) {
            Icon(JIcons.Pencil, null, tint = J.textQuiet, modifier = Modifier.size(18.dp))
        }
    }
    Hairline(Modifier.padding(start = PageEdge))
    }
}

@Composable
private fun Dock(
    tabs: List<UserList>,
    current: UserList?,
    onSelect: (UserList) -> Unit,
    onNewList: () -> Unit,
    bar: Bar,
    input: String,
    onInput: (String) -> Unit,
    onSubmit: () -> Unit,
    onCancel: () -> Unit,
    onRemove: () -> Unit,
    focus: FocusRequester,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(J.bg)
            .navigationBarsPadding()
            .padding(bottom = 12.dp),
    ) {
        if (tabs.isNotEmpty() || bar == Bar.NewList) {
            val row = rememberLazyListState()
            LaunchedEffect(current?.id) {
                val i = tabs.indexOfFirst { it.id == current?.id }
                if (i >= 0) row.animateScrollToItem(i)
            }
            Hairline()
            LazyRow(
                state = row,
                contentPadding = PaddingValues(start = PageEdge - 12.dp, end = PageEdge),
                modifier = Modifier.fadeEdges(start = row.canScrollBackward, end = row.canScrollForward),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items(tabs, key = { it.id }) { l -> Tab(l, l.id == current?.id, { onSelect(l) }) }
                item(key = "new") { NewTab(bar == Bar.NewList, onNewList) }
            }
            Spacer(Modifier.height(8.dp))
        }
        AnimatedVisibility(bar is Bar.Edit, enter = fadeIn(J.fast()), exit = fadeOut(J.fast())) {
            Text("Editing", style = JType.label.copy(color = J.accent), modifier = Modifier.padding(start = PageEdge, bottom = 6.dp))
        }
        val placeholder = when (bar) {
            Bar.Add -> current?.let { "Add to ${it.name}" } ?: "New list name"
            Bar.NewList -> "New list name"
            is Bar.Edit -> ""
        }
        val adding = bar == Bar.Add && current == null
        // The box lines up with the page edge on both sides; Cancel (an icon, no border) may sit closer to the edge.
        Row(Modifier.fillMaxWidth().padding(start = PageEdge, end = if (bar == Bar.Add) PageEdge else 12.dp), verticalAlignment = Alignment.CenterVertically) {
            var focused by remember { mutableStateOf(false) }
            Row(
                Modifier
                    .weight(1f)
                    .heightIn(min = 52.dp)
                    .clip(J.r6)
                    .border(1.dp, if (focused) J.accent.copy(alpha = 0.6f) else J.lineControl, J.r6)
                    .onFocusChanged { focused = it.hasFocus }
                    .padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f).padding(vertical = 14.dp)) {
                    if (input.isEmpty()) Text(placeholder, style = JType.body.copy(color = J.textQuiet), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    BasicTextField(
                        value = input,
                        onValueChange = onInput,
                        textStyle = JType.body.copy(fontSize = 17.sp),
                        cursorBrush = SolidColor(J.accent),
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = if (bar == Bar.Add && !adding) ImeAction.Send else ImeAction.Done),
                        keyboardActions = KeyboardActions(onSend = { onSubmit() }, onDone = { onSubmit() }),
                        modifier = Modifier
                            .fillMaxWidth()
                            .focusRequester(focus)
                            .semantics { contentDescription = placeholder.ifEmpty { "Item text" } },
                    )
                }
                if (bar is Bar.Edit) {
                    RoundBtn(JIcons.Trash, "Remove", onRemove, Color.Transparent, J.danger)
                    Spacer(Modifier.width(6.dp))
                }
                RoundBtn(
                    if (bar == Bar.Add) JIcons.Plus else JIcons.Check,
                    when (bar) {
                        Bar.Add -> if (adding) "Make list" else "Add"
                        Bar.NewList -> "Make list"
                        is Bar.Edit -> "Save"
                    },
                    onSubmit,
                    if (input.isNotBlank()) J.accent else Color.Transparent,
                    if (input.isNotBlank()) J.onAccent else J.textQuiet,
                )
            }
            if (bar != Bar.Add) {
                Spacer(Modifier.width(6.dp))
                Box(
                    Modifier.size(52.dp).clip(J.r6).pressable(onCancel).semantics { contentDescription = "Cancel" },
                    contentAlignment = Alignment.Center,
                ) { Icon(JIcons.Close, null, tint = J.textDim, modifier = Modifier.size(20.dp)) }
            }
        }
    }
}

@Composable
private fun RoundBtn(icon: ImageVector, label: String, onClick: () -> Unit, fill: androidx.compose.ui.graphics.Color, tint: androidx.compose.ui.graphics.Color, size: Dp = 40.dp) {
    Box(
        Modifier.minimumInteractiveComponentSize().size(size).clip(J.r6).background(fill).pressable(onClick).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Icon(icon, null, tint = tint, modifier = Modifier.size(20.dp)) }
}

/** A list's tab: its name and open count; the chosen one in full text, underlined in the accent. */
@Composable
private fun Tab(list: UserList, selected: Boolean, onClick: () -> Unit) {
    val open = list.items.count { !it.done }
    val accent = J.accent
    Box(
        Modifier
            .height(48.dp)
            .drawBehind { if (selected) drawRect(accent, Offset(0f, size.height - 2.dp.toPx()), Size(size.width, 2.dp.toPx())) }
            .pressable(onClick, role = Role.Tab)
            .semantics { if (selected) stateDescription = "Selected" }
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(list.name, style = JType.body.copy(fontSize = 15.sp, color = if (selected) J.text else J.textDim, fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal), maxLines = 1)
            if (open > 0) {
                Spacer(Modifier.width(6.dp))
                Text("$open", style = JType.caption)
            }
        }
    }
}

@Composable
private fun NewTab(active: Boolean, onClick: () -> Unit) {
    SecondaryButton(
        "New list",
        onClick,
        Modifier.padding(start = 8.dp),
        icon = JIcons.Plus,
        edge = if (active) J.accent.copy(alpha = 0.6f) else J.lineControl,
    )
}
