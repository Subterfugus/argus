package dev.jarvis.app.ui.chat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import dev.jarvis.app.JarvisApp
import dev.jarvis.app.net.ChecklistRow
import dev.jarvis.app.net.checklistRows
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jarvis.app.net.ToolCallView
import dev.jarvis.app.net.ToolStatus
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.fadeEdges
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/*
 * Phone rendering of protocol `Visual` (ToolCallView.visual). Deliberately modest: maps become a summary
 * card with an "Open in Maps" button, charts are simple Canvas bars/lines, the rest are plain layouts.
 * Unknown kinds render nothing.
 */

// ───────────────────────── lenient JSON access ─────────────────────────

private fun JsonElement?.obj(): JsonObject? = this as? JsonObject
private fun JsonElement?.arr(): List<JsonElement> = (this as? JsonArray)?.toList().orEmpty()
private fun JsonObject?.str(k: String): String? = (this?.get(k) as? JsonPrimitive)?.takeIf { it.isString || it.content != "null" }?.content?.takeIf { it.isNotBlank() }
private fun JsonObject?.num(k: String): Double? = (this?.get(k) as? JsonPrimitive)?.content?.toDoubleOrNull()
private fun JsonObject?.bool(k: String): Boolean = (this?.get(k) as? JsonPrimitive)?.content == "true"
private fun JsonElement?.numOrNull(): Double? = (this as? JsonPrimitive)?.content?.toDoubleOrNull()
private fun JsonElement?.strOrNull(): String? = (this as? JsonPrimitive)?.content

private val KNOWN = setOf("map", "chart", "table", "card", "timeline", "checklist", "diagram", "quiz", "weather", "stock", "stocks", "image")

/** Rendering tools (show_*) and the briefing's widgets (briefing_*) need no chip once their visual is shown. */
fun isRenderedVisual(c: ToolCallView): Boolean =
    c.status == ToolStatus.DONE && (c.name.startsWith("show_") || c.name.startsWith("briefing_")) && c.visual.obj()?.str("kind") in KNOWN

/** A briefing reply: its spoken summary leads and the widgets follow (like the desktop). */
fun widgetsFollowText(calls: List<ToolCallView>): Boolean = calls.any { it.name.startsWith("briefing_") }

@Composable
fun VisualsBlock(calls: List<ToolCallView>, modifier: Modifier = Modifier) {
    val visuals = calls.filter { it.status == ToolStatus.DONE }.mapNotNull { c -> c.visual.obj()?.takeIf { it.str("kind") in KNOWN }?.let { c.id to it } }
    if (visuals.isEmpty()) return
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        visuals.forEach { (id, v) -> androidx.compose.runtime.key(id) { VisualCard(v) } }
    }
}

@Composable
private fun Frame(v: JsonObject, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Hairline()
        v.str("title")?.let { Text(it, style = JType.section, modifier = Modifier.padding(top = 2.dp)) }
        content()
        v.str("caption")?.let { Text(it, style = JType.caption) }
    }
}

@Composable
private fun VisualCard(v: JsonObject) {
    when (v.str("kind")) {
        "map" -> Frame(v) { MapSummary(v) }
        "chart" -> Frame(v) { ChartView(v) }
        "table" -> Frame(v) { TableView(v) }
        "card" -> CardView(v)
        "timeline" -> Frame(v) { TimelineView(v) }
        "checklist" -> Frame(v) { ChecklistView(v) }
        "diagram" -> Frame(v) { DiagramView(v) }
        "quiz" -> Frame(v) { QuizView(v) }
        "weather" -> WeatherView(v)
        "stock" -> StockView(v)
        "stocks" -> StocksView(v)
        "image" -> Frame(v) { ImageVisualView(v) }
    }
}

// ───────────────────────── helpers ─────────────────────────

private fun open(ctx: Context, vararg uris: String) {
    for (u in uris) {
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(u)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (_: ActivityNotFoundException) {
        } catch (_: SecurityException) {
        }
    }
}

@Composable
private fun PillButton(text: String, onClick: () -> Unit) {
    Row(
        Modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .pressable(onClick)
            .padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(JIcons.Link, null, tint = J.textDim, modifier = Modifier.size(15.dp))
        Spacer(Modifier.width(8.dp))
        Text(text, style = JType.heading.copy(fontSize = 14.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

private fun fmtDistance(m: Double) = if (m < 1000) "${(m / 10).roundToInt() * 10} m" else if (m < 10_000) "%.1f km".format(m / 1000) else "${(m / 1000).roundToInt()} km"
private fun fmtDuration(s: Double): String {
    val min = max(1, (s / 60).roundToInt())
    return if (min < 60) "$min min" else if (min % 60 == 0) "${min / 60} h" else "${min / 60} h ${min % 60} min"
}
private fun fmtValue(n: Double): String = if (abs(n) >= 100 || n == Math.floor(n)) "%,d".format(n.roundToInt()) else "%.1f".format(n)

// ───────────────────────── map ─────────────────────────

@Composable
private fun MapSummary(v: JsonObject) {
    val ctx = LocalContext.current
    val markers = v["markers"].arr().mapNotNull { it.obj() }.filter { it.num("lat") != null && it.num("lon") != null }
    val route = v["route"].obj()
    if (route != null) {
        val dur = route.num("durationS")
        val dist = route.num("distanceM")
        Row(verticalAlignment = Alignment.Bottom) {
            dur?.let { Text(fmtDuration(it), style = JType.title.copy(fontSize = 22.sp)) }
            dist?.let { Text("  ·  ${fmtDistance(it)}", style = JType.body.copy(color = J.textDim)) }
        }
        route["steps"].arr().mapNotNull { it.strOrNull() }.take(6).forEachIndexed { i, s ->
            Text("${i + 1}. $s", style = JType.small, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        val dest = markers.firstOrNull { it.str("role") == "destination" } ?: markers.lastOrNull()
        if (dest != null) {
            val lat = dest.num("lat")!!
            val lon = dest.num("lon")!!
            val mode = when (route.str("mode")) { "walking" -> "w"; "cycling" -> "b"; else -> "d" }
            val origin = markers.firstOrNull { it.str("role") == "origin" }
            val web = "https://www.google.com/maps/dir/?api=1" +
                (origin?.let { "&origin=${it.num("lat")},${it.num("lon")}" } ?: "") +
                "&destination=$lat,$lon&travelmode=${when (mode) { "w" -> "walking"; "b" -> "bicycling"; else -> "driving" }}"
            PillButton("Navigate in Maps") { open(ctx, "google.navigation:q=$lat,$lon&mode=$mode", web) }
        }
        return
    }
    val places = markers.filter { it.str("role") != "you" }
    places.take(6).forEachIndexed { i, m ->
        Row(verticalAlignment = Alignment.Top) {
            if (places.size > 1) {
                Text("${i + 1}", style = JType.mono.copy(color = J.textQuiet), modifier = Modifier.width(22.dp).padding(top = 2.dp))
            }
            Column(Modifier.weight(1f).pressable({ openPlace(ctx, m) }, bounded = true)) {
                Text(m.str("label") ?: "Pin", style = JType.body.copy(fontSize = 15.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                m.str("detail")?.let { Text(it, style = JType.caption.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
        }
    }
    (places.firstOrNull() ?: markers.firstOrNull())?.let { first ->
        PillButton("Open in Maps") { openPlace(ctx, first) }
    }
}

private fun openPlace(ctx: Context, m: JsonObject) {
    val lat = m.num("lat") ?: return
    val lon = m.num("lon") ?: return
    val label = Uri.encode(m.str("label") ?: "Pin")
    open(ctx, "geo:$lat,$lon?q=$lat,$lon($label)", "https://www.google.com/maps/search/?api=1&query=$lat,$lon")
}

// ───────────────────────── chart ─────────────────────────

private val SERIES = listOf(J.accent, J.warm, J.success, Color(0xFFC4B5FD))

@Composable
private fun ChartView(v: JsonObject) {
    val labels = v["labels"].arr().map { it.strOrNull().orEmpty() }
    val series = v["series"].arr().mapNotNull { it.obj() }.take(4).map { s -> (s.str("name") ?: "") to s["values"].arr().map { it.numOrNull() } }
    if (labels.isEmpty() || series.isEmpty()) return
    val unit = v.str("unit").orEmpty()
    val type = v.str("type") ?: "bar"
    val all = series.flatMap { it.second }.filterNotNull()
    if (all.isEmpty()) return
    val zero = if (v.containsKey("zero")) v.bool("zero") else type == "bar"
    var lo = all.min()
    var hi = all.max()
    if (zero) { lo = min(0.0, lo); hi = max(0.0, hi) }
    if (lo == hi) { lo -= 1; hi += 1 }
    val n = labels.size
    val sum = "Chart: " + series.joinToString("; ") { (name, vals) -> "$name " + vals.mapIndexed { i, x -> "${labels.getOrNull(i)} ${x?.let(::fmtValue) ?: "-"}" }.joinToString(", ") }
    if (series.size > 1) {
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            series.forEachIndexed { k, (name, _) ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(width = 10.dp, height = 3.dp).clip(RoundedCornerShape(2.dp)).background(SERIES[k]))
                    Spacer(Modifier.width(6.dp))
                    Text(name, style = JType.caption.copy(color = J.textDim))
                }
            }
        }
    }
    Row {
        Column(Modifier.height(140.dp).padding(end = 6.dp), verticalArrangement = Arrangement.SpaceBetween, horizontalAlignment = Alignment.End) {
            Text(fmtValue(hi) + unit, style = JType.mono.copy(fontSize = 10.sp, color = J.textFaint))
            Text(fmtValue(lo) + unit, style = JType.mono.copy(fontSize = 10.sp, color = J.textFaint))
        }
        Canvas(Modifier.weight(1f).height(140.dp).semantics { contentDescription = sum }) {
            val w = size.width
            val h = size.height
            fun y(x: Double) = (h - ((x - lo) / (hi - lo)) * h).toFloat()
            for (t in 0..3) {
                val yy = h * t / 3f
                drawLine(Color.White.copy(alpha = 0.07f), Offset(0f, yy), Offset(w, yy), 1f)
            }
            if (type == "bar") {
                val band = w / n
                val gw = band * 0.7f
                val bw = gw / series.size
                val base = y(max(lo, min(0.0, hi)))
                series.forEachIndexed { k, (_, vals) ->
                    vals.forEachIndexed { i, x ->
                        if (x == null) return@forEachIndexed
                        val left = band * i + (band - gw) / 2 + bw * k
                        val top = min(y(x), base)
                        drawRoundRect(SERIES[k].copy(alpha = 0.9f), Offset(left + 1f, top), Size(max(2f, bw - 2f), max(2f, abs(base - y(x)))), CornerRadius(4f, 4f))
                    }
                }
            } else {
                series.forEachIndexed { k, (_, vals) ->
                    val path = Path()
                    var started = false
                    vals.forEachIndexed { i, x ->
                        if (x == null) { started = false; return@forEachIndexed }
                        val px = if (n == 1) w / 2 else w * i / (n - 1)
                        if (!started) path.moveTo(px, y(x)) else path.lineTo(px, y(x))
                        started = true
                    }
                    drawPath(path, SERIES[k], style = Stroke(width = 5f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
            }
        }
    }
    Row(Modifier.fillMaxWidth().padding(start = 28.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(labels.first(), style = JType.mono.copy(fontSize = 10.sp, color = J.textFaint))
        if (n > 2) Text(labels[n / 2], style = JType.mono.copy(fontSize = 10.sp, color = J.textFaint))
        if (n > 1) Text(labels.last(), style = JType.mono.copy(fontSize = 10.sp, color = J.textFaint))
    }
}

// ───────────────────────── table ─────────────────────────

@Composable
private fun TableView(v: JsonObject) {
    val cols = v["columns"].arr().map { it.strOrNull().orEmpty() }
    val rows = v["rows"].arr().map { r -> r.arr().map { it.strOrNull().orEmpty() } }
    val right = v["align"].arr().map { it.strOrNull() == "right" }
    if (cols.isEmpty()) return
    val colW = if (cols.size <= 3) null else 112.dp
    // Only fixed-width columns scroll sideways: inside horizontalScroll the width is unbounded, so the weighted
    // (≤3 column) cells measured to nothing and the card was a tall empty box (the briefing's agents table).
    Column(if (colW == null) Modifier.fillMaxWidth() else Modifier.horizontalScroll(rememberScrollState())) {
        @Composable
        fun Line(cells: List<String>, header: Boolean) {
            Row(Modifier.then(if (colW == null) Modifier.fillMaxWidth() else Modifier).padding(vertical = 7.dp)) {
                cols.indices.forEach { i ->
                    val m = if (colW == null) Modifier.weight(1f) else Modifier.width(colW)
                    Text(
                        cells.getOrNull(i).orEmpty(),
                        style = if (header) JType.caption.copy(color = J.textDim, fontWeight = FontWeight.Medium) else JType.small.copy(color = J.text),
                        textAlign = if (right.getOrNull(i) == true) TextAlign.End else TextAlign.Start,
                        modifier = m.padding(horizontal = 4.dp),
                    )
                }
            }
        }
        Line(cols, true)
        rows.take(30).forEach { r ->
            Box(Modifier.then(if (colW == null) Modifier.fillMaxWidth() else Modifier.width(colW * cols.size)).height(1.dp).background(J.hairline))
            Line(r, false)
        }
    }
}

// ───────────────────────── card ─────────────────────────

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CardView(v: JsonObject) {
    val ctx = LocalContext.current
    Frame(JsonObject(v.filterKeys { it != "title" && it != "caption" })) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            v.str("title")?.let { Text(it, style = JType.title.copy(fontSize = 18.sp)) }
            v.str("subtitle")?.let { Text(it, style = JType.small) }
        }
        v.str("body")?.let { Text(it, style = JType.small, maxLines = 6, overflow = TextOverflow.Ellipsis) }
        v["facts"].arr().mapNotNull { it.obj() }.forEach { f ->
            Row {
                Text(f.str("label").orEmpty(), style = JType.label, modifier = Modifier.widthIn(min = 96.dp).padding(top = 2.dp))
                Text(f.str("value").orEmpty(), style = JType.small.copy(color = J.text))
            }
        }
        val links = v["links"].arr().mapNotNull { it.obj() }.filter { it.str("url")?.startsWith("http") == true }
        val listLike = links.size > 1 && v.str("body") == null && v["facts"].arr().isEmpty() && v["image"].obj() == null
        if (listLike) {
            // Only a title and links (the briefing's headlines): one wrapping row per link.
            Column {
                links.take(6).forEach { l ->
                    Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairline))
                    Row(
                        Modifier.fillMaxWidth().pressable({ open(ctx, l.str("url")!!) }, bounded = true).padding(vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(l.str("label") ?: "Open", style = JType.small.copy(color = J.text), modifier = Modifier.weight(1f))
                        Spacer(Modifier.width(10.dp))
                        Icon(JIcons.Link, null, tint = J.textFaint, modifier = Modifier.size(14.dp))
                    }
                }
            }
        } else if (links.isNotEmpty()) {
            // Wraps instead of running off the side of the screen.
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                links.take(3).forEach { l -> PillButton(l.str("label") ?: "Open") { open(ctx, l.str("url")!!) } }
            }
        }
        v.str("caption")?.let { Text(it, style = JType.caption) }
    }
}

// ───────────────────────── timeline / steps / checklist ─────────────────────────

@Composable
private fun TimelineView(v: JsonObject) {
    v["items"].arr().mapNotNull { it.obj() }.forEachIndexed { i, it ->
        Row {
            Box(Modifier.padding(top = 7.dp).size(7.dp).clip(CircleShape).background(if (i == 0) J.accent else J.textQuiet))
            Spacer(Modifier.width(12.dp))
            Column {
                it.str("date")?.let { d -> Text(d, style = JType.mono.copy(fontSize = 12.sp, color = J.textQuiet)) }
                Text(it.str("title").orEmpty(), style = JType.body.copy(fontSize = 15.sp))
                it.str("detail")?.let { d -> Text(d, style = JType.small) }
            }
        }
    }
}

@Composable
private fun ChecklistView(v: JsonObject) {
    val snapshot = v["items"].arr().mapNotNull { it.obj() }.map { ChecklistRow(it.str("id"), it.str("text").orEmpty(), it.str("detail"), it.bool("done")) }
    val checklist = v.str("style") == "checklist"
    // A saved list (1.7): show it as it is now (the phone's saved copy) and tick it there; it reaches the PC
    // now or when it's back in reach.
    val listId = if (checklist) v.str("listId") else null
    val ctx = LocalContext.current
    val store = remember(ctx) { (ctx.applicationContext as? JarvisApp)?.let { runCatching { it.graph.lists }.getOrNull() } }
    val lists = store?.lists?.collectAsState()
    val live = listId?.let { id -> lists?.value?.firstOrNull { it.id == id } }
    val rows = checklistRows(snapshot, live)
    val local = remember(v) { mutableStateListOf(*snapshot.map { it.done }.toTypedArray()) }
    rows.forEachIndexed { i, it ->
        val isDone = if (live != null) it.done else local.getOrElse(i) { false }
        val toggle = {
            if (live != null && store != null && it.id != null) store.setDone(live.id, it.id, !it.done) else if (i < local.size) local[i] = !local[i]
        }
        Row(
            Modifier.fillMaxWidth().then(if (checklist) Modifier.heightIn(min = 40.dp).pressable(toggle, role = androidx.compose.ui.semantics.Role.Checkbox) else Modifier),
            verticalAlignment = Alignment.Top,
        ) {
            if (checklist) {
                Box(
                    Modifier.padding(top = 2.dp).size(20.dp).clip(RoundedCornerShape(4.dp)).background(if (isDone) J.accent else Color.Transparent).border(1.5.dp, if (isDone) J.accent else J.lineControl, RoundedCornerShape(4.dp)),
                    contentAlignment = Alignment.Center,
                ) { if (isDone) Icon(JIcons.Check, null, tint = J.bg, modifier = Modifier.size(13.dp)) }
            } else {
                Text("${i + 1}", style = JType.mono.copy(color = J.textQuiet), maxLines = 1, modifier = Modifier.widthIn(min = 20.dp).padding(top = 2.dp))
            }
            Spacer(Modifier.width(12.dp))
            Column {
                Text(
                    it.text,
                    style = JType.body.copy(fontSize = 15.sp, color = if (checklist && isDone) J.textFaint else J.text, textDecoration = if (checklist && isDone) TextDecoration.LineThrough else null),
                )
                it.detail?.let { d -> Text(d, style = JType.small) }
            }
        }
    }
}

// ───────────────────────── diagram / quiz ─────────────────────────

@Composable
private fun DiagramView(v: JsonObject) {
    val labels = v["nodes"].arr().mapNotNull { it.obj() }.associate { (it.str("id") ?: "") to (it.str("label") ?: it.str("id") ?: "") }
    v["edges"].arr().mapNotNull { it.obj() }.forEach { e ->
        val from = labels[e.str("from")] ?: e.str("from").orEmpty()
        val to = labels[e.str("to")] ?: e.str("to").orEmpty()
        Text(
            "$from  →  $to" + (e.str("label")?.let { "  ($it)" } ?: ""),
            style = JType.small.copy(color = J.text),
        )
    }
}

@Composable
private fun QuizView(v: JsonObject) {
    val options = v["options"].arr().map { it.strOrNull().orEmpty() }
    val answer = v.num("answer")?.toInt() ?: -1
    val picked = remember(v) { mutableStateOf<Int?>(null) }
    v.str("question")?.let { Text(it, style = JType.section) }
    options.forEachIndexed { i, o ->
        val p = picked.value
        val right = p != null && i == answer
        val wrong = p != null && i == p && i != answer
        val border = when { right -> J.success; wrong -> J.danger; else -> J.lineControl }
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(J.r6).border(1.dp, border, J.r6)
                .pressable({ if (picked.value == null) picked.value = i }, enabled = p == null).padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(('A' + i).toString(), style = JType.mono.copy(color = if (right) J.success else if (wrong) J.danger else J.textDim))
            Spacer(Modifier.width(12.dp))
            Text(o, style = JType.body.copy(fontSize = 15.sp))
        }
    }
    picked.value?.let { p ->
        Text(
            (if (p == answer) "Correct. " else "Not quite — it's ${'A' + answer}. ") + (v.str("explanation") ?: ""),
            style = JType.small.copy(color = if (p == answer) J.success else J.warm),
        )
    }
}

// ───────────────────────── weather ─────────────────────────

/** WMO weather code → icon (night variants when isDay is false). */
private fun skyIcon(code: Int, isDay: Boolean): ImageVector = when {
    code >= 95 -> JIcons.CloudLightning
    code in 71..77 || code == 85 || code == 86 -> JIcons.CloudSnow
    code in 61..67 || code in 80..82 -> JIcons.CloudRain
    code in 51..57 -> JIcons.CloudDrizzle
    code == 45 || code == 48 -> JIcons.CloudFog
    code == 3 -> JIcons.Cloud
    code == 1 || code == 2 -> if (isDay) JIcons.CloudSun else JIcons.CloudMoon
    else -> if (isDay) JIcons.Sun else JIcons.Moon
}

/** A temperature with a real minus sign. */
private fun deg(n: Double?): String = n?.roundToInt()?.let { if (it < 0) "−${-it}" else "$it" } ?: "–"
private fun JsonObject.isDay(): Boolean = (this["isDay"] as? JsonPrimitive)?.content != "false"
private val RAIN = Color(0xFF84B6EC)
private const val RAIN_SHOWN = 20

/** Weather widget: the temperature now (the one loud thing), today's range, the next hours and days. */
@Composable
private fun WeatherView(v: JsonObject) {
    val now = v["now"].obj() ?: return
    val today = v["today"].obj()
    val unit = v.str("unit") ?: "°"
    val isDay = now.isDay()
    val code = now.num("code")?.toInt() ?: 3
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Hairline()
        Row(verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f)) {
                v.str("place")?.let { Text(it, style = JType.caption.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis) }
                Row(verticalAlignment = Alignment.Top) {
                    Text(deg(now.num("temp")), style = JType.display.copy(fontSize = 48.sp, lineHeight = 54.sp))
                    Text(unit, style = JType.small.copy(color = J.textFaint), modifier = Modifier.padding(top = 8.dp, start = 3.dp))
                }
                now.str("condition")?.let { Text(it, style = JType.small.copy(color = J.text)) }
            }
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(skyIcon(code, isDay), null, tint = if (isDay && code <= 2) J.warm else J.textDim, modifier = Modifier.size(34.dp))
                today?.let { t -> Text("H ${deg(t.num("high"))}°  L ${deg(t.num("low"))}°", style = JType.caption.copy(color = J.textDim)) }
            }
        }
        val facts = listOfNotNull(
            now.num("feels")?.takeIf { it != now.num("temp") }?.let { "Feels like ${deg(it)}°" },
            now.str("wind"),
            now.num("humidity")?.let { "Humidity ${it.roundToInt()}%" },
        )
        if (facts.isNotEmpty()) Text(facts.joinToString("  ·  "), style = JType.caption.copy(color = J.textDim))

        // National Weather Service alerts (US homes): one line each, a severe one in the danger colour, as on the PC.
        val alerts = v["alerts"].arr().mapNotNull { it.obj() }.filter { !it.str("event").isNullOrBlank() }
        if (alerts.isNotEmpty()) {
            Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                alerts.forEach { a ->
                    val severe = (a["severe"] as? JsonPrimitive)?.content == "true"
                    Row(verticalAlignment = Alignment.Top) {
                        Icon(JIcons.Alert, null, tint = if (severe) J.danger else J.textQuiet, modifier = Modifier.padding(top = 2.dp).size(14.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(
                            buildAnnotatedString {
                                withStyle(SpanStyle(color = if (severe) J.danger else J.text)) { append(a.str("event").orEmpty()) }
                                a.str("until")?.let { withStyle(SpanStyle(color = J.textDim)) { append(" until $it") } }
                            },
                            style = JType.small,
                        )
                    }
                }
            }
        }

        val hours = v["hours"].arr().mapNotNull { it.obj() }.take(8)
        if (hours.isNotEmpty()) {
            Hairline()
            val hourScroll = rememberScrollState()
            Row(Modifier.fadeEdges(end = hourScroll.canScrollForward).horizontalScroll(hourScroll)) {
                hours.forEachIndexed { i, h ->
                    val p = h.num("precip")?.roundToInt() ?: 0
                    Column(Modifier.width(48.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("${deg(h.num("temp"))}°", style = JType.caption.copy(color = if (i == 0) J.text else J.textDim))
                        Icon(skyIcon(h.num("code")?.toInt() ?: code, h.isDay()), null, tint = J.textDim, modifier = Modifier.size(18.dp))
                        Text(if (p >= RAIN_SHOWN) "$p%" else " ", style = JType.caption.copy(color = RAIN, fontSize = 11.sp))
                        Text(
                            h.str("time").orEmpty(),
                            style = JType.caption.copy(color = if (i == 0) J.accent else J.textFaint, fontSize = 11.sp, fontWeight = if (i == 0) FontWeight.Medium else FontWeight.Normal),
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        val days = v["days"].arr().mapNotNull { it.obj() }
        if (days.isNotEmpty()) {
            Hairline()
            // One shared scale for every bar, today's range included.
            val lo = (days.mapNotNull { it.num("low") } + listOfNotNull(today?.num("low"))).minOrNull() ?: 0.0
            val hi = (days.mapNotNull { it.num("high") } + listOfNotNull(today?.num("high"))).maxOrNull() ?: 1.0
            val span = max(1.0, hi - lo)
            val accent = J.accent
            // The label columns grow with the font size, so "Thu 3" or "-12°" never wraps and every row still lines up.
            val fs = LocalDensity.current.fontScale.coerceAtLeast(1f)
            val dayW = (48 * fs).dp
            val numW = (34 * fs).dp
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                days.forEach { d ->
                    val pp = d.num("precipChance")?.roundToInt() ?: 0
                    val a = (((d.num("low") ?: lo) - lo) / span).toFloat()
                    val b = (((d.num("high") ?: lo) - lo) / span).toFloat()
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(d.str("day").orEmpty(), style = JType.small.copy(color = J.text), maxLines = 1, modifier = Modifier.width(dayW))
                        Icon(skyIcon(d.num("code")?.toInt() ?: 3, true), null, tint = J.textDim, modifier = Modifier.size(18.dp))
                        Text(if (pp >= RAIN_SHOWN) "$pp%" else "", style = JType.caption.copy(color = RAIN), maxLines = 1, modifier = Modifier.width(numW + 6.dp).padding(start = 6.dp))
                        Text("${deg(d.num("low"))}°", style = JType.caption.copy(color = J.textFaint), textAlign = TextAlign.End, maxLines = 1, modifier = Modifier.width(numW))
                        Canvas(Modifier.weight(1f).padding(horizontal = 8.dp).height(4.dp)) {
                            val r = CornerRadius(size.height / 2, size.height / 2)
                            drawRoundRect(Color.White.copy(alpha = 0.07f), cornerRadius = r)
                            val x0 = size.width * a
                            val w = max(size.height, size.width * (b - a))
                            drawRoundRect(accent, Offset(x0, 0f), Size(w, size.height), cornerRadius = r)
                        }
                        Text("${deg(d.num("high"))}°", style = JType.caption.copy(color = J.text), maxLines = 1, modifier = Modifier.width(numW))
                    }
                }
            }
        }
        today?.str("rain")?.let { Text(it, style = JType.caption.copy(color = RAIN)) }
        v.str("caption")?.let { Text(it, style = JType.caption) }
    }
}
