package dev.jarvis.app.ui.chat

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.jarvis.app.ui.chat.StockMath.arr
import dev.jarvis.app.ui.chat.StockMath.num
import dev.jarvis.app.ui.chat.StockMath.str
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.abs
import kotlin.math.roundToInt

/*
 * The stock_analysis widgets on the phone (protocol StockVisual "stock" and StocksVisual "stocks"), built like the
 * desktop's Stock.tsx: one frame, sections divided by single hairlines, colour only where it means something (green
 * up, red down, the accent on the chosen range, one fixed hue per symbol when comparing). Range buttons are outlined
 * and the chosen one filled, so they read as buttons. Dragging across a chart reads a day's price.
 */

/** One hue per symbol (the desktop's --stk-c0..3): no green or red, which mean up and down. */
private val SYMBOL_COLORS = listOf(Color(0xFF3987E5), Color(0xFFD95926), Color(0xFF9085E9), Color(0xFFC98500))

private fun tone(n: Double?): Color = when {
    n == null -> J.text
    n >= 0 -> J.success
    else -> J.danger
}

private fun toneOf(s: String?): Color = when (s) {
    "up" -> J.success
    "down" -> J.danger
    else -> J.text
}

private fun openUrl(ctx: Context, url: String) {
    if (!url.startsWith("https://") && !url.startsWith("http://")) return
    try {
        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: ActivityNotFoundException) {
    } catch (_: SecurityException) {
    }
}

private val STATE = mapOf("open" to "Market open", "pre" to "Pre-market", "post" to "After hours", "closed" to "Market closed")

private fun asOfText(ms: Long, state: String?, zone: ZoneId): String {
    val at = Instant.ofEpochMilli(ms).atZone(zone)
    val today = at.toLocalDate() == java.time.LocalDate.now(zone)
    val t = DateTimeFormatter.ofPattern(if (today) "h:mm a" else "MMM d, h:mm a").format(at)
    return listOfNotNull(STATE[state], "as of $t").joinToString(" · ")
}

private fun fmtTick(sec: Long, key: String, zone: ZoneId): String {
    val d = Instant.ofEpochSecond(sec).atZone(zone)
    val p = when (key) {
        "1D" -> "h:mm a"
        "5D" -> "EEE"
        "1M" -> "MMM d"
        "5Y" -> "yyyy"
        else -> "MMM"
    }
    return DateTimeFormatter.ofPattern(p).format(d)
}

private fun fmtWhen(sec: Long, intraday: Boolean, zone: ZoneId): String =
    DateTimeFormatter.ofPattern(if (intraday) "EEE MMM d, h:mm a" else "EEE MMM d, yyyy").format(Instant.ofEpochSecond(sec).atZone(zone))

// ───────────────────────── shared pieces ─────────────────────────

@Composable
private fun StockFrame(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Rule()
        content()
    }
}

@Composable
private fun Rule() = Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairline))

@Composable
private fun SectionTitle(text: String, aside: String? = null) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
        Text(text, style = JType.section.copy(fontSize = 16.sp, lineHeight = 22.sp), modifier = Modifier.weight(1f))
        aside?.let { Text(it, style = JType.caption.copy(color = J.textDim), textAlign = TextAlign.End) }
    }
}

/** Equal-width range tabs across the widget over a hairline; the chosen one underlined in the accent. */
@Composable
private fun RangeChips(keys: List<String>, value: String, onPick: (String) -> Unit) {
    Box(Modifier.fillMaxWidth()) {
        Box(Modifier.align(Alignment.BottomStart).fillMaxWidth().height(1.dp).background(J.hairline))
        Row(Modifier.fillMaxWidth()) {
            keys.forEach { k ->
                val on = k == value
                Box(
                    Modifier
                        .weight(1f)
                        .height(48.dp)
                        .pressable({ onPick(k) }, role = Role.RadioButton)
                        .semantics { selected = on },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(k, style = JType.mono.copy(fontSize = 12.sp, color = if (on) J.text else J.textDim, fontWeight = if (on) FontWeight.Medium else FontWeight.Normal))
                    if (on) Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth(0.7f).height(2.dp).background(J.accent))
                }
            }
        }
    }
}

@Composable
private fun BenchToggle(on: Boolean, name: String, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .heightIn(min = 48.dp)
            .clip(J.r6)
            .border(1.dp, J.lineControl, J.r6)
            .pressable({ onChange(!on) }, role = Role.Checkbox)
            .semantics { selected = on }
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(14.dp).clip(RoundedCornerShape(3.dp)).background(if (on) J.accent else Color.Transparent).border(1.5.dp, if (on) J.accent else J.textDim, RoundedCornerShape(3.dp)),
            contentAlignment = Alignment.Center,
        ) { if (on) Icon(JIcons.Check, null, tint = J.onAccent, modifier = Modifier.size(11.dp)) }
        Spacer(Modifier.width(7.dp))
        Text("vs $name", style = JType.caption.copy(color = J.text))
    }
}

/** Index of the point under x, the plot running from padL to width − padR. */
private fun indexAt(x: Float, width: Float, padL: Float, padR: Float, n: Int): Int =
    (((x - padL) / (width - padL - padR).coerceAtLeast(1f)) * (n - 1)).roundToInt().coerceIn(0, n - 1)

/** Tap or drag sideways to pick a point (vertical drags still scroll the chat). Paddings in dp. */
private fun Modifier.scrub(key: Any, n: Int, padLdp: Int, padRdp: Int, onIndex: (Int?) -> Unit): Modifier =
    this
        .pointerInput(key) { detectTapGestures { o -> onIndex(indexAt(o.x, size.width.toFloat(), padLdp.dp.toPx(), padRdp.dp.toPx(), n)) } }
        .pointerInput(key) {
            val at = { x: Float -> indexAt(x, size.width.toFloat(), padLdp.dp.toPx(), padRdp.dp.toPx(), n) }
            detectHorizontalDragGestures(onDragStart = { o -> onIndex(at(o.x)) }) { change, _ -> onIndex(at(change.position.x)) }
        }

private fun DrawScope.label(m: TextMeasurer, text: String, style: TextStyle, x: Float, y: Float, alignEnd: Boolean = false, center: Boolean = false) {
    val r = m.measure(text, style)
    val left = when {
        alignEnd -> x - r.size.width
        center -> x - r.size.width / 2f
        else -> x
    }
    drawText(r, topLeft = Offset(left.coerceIn(0f, (size.width - r.size.width).coerceAtLeast(0f)), y - r.size.height / 2f))
}

@Composable
private fun XLabels(t: List<Long>, key: String, zone: ZoneId, startPad: Int = 0, endPad: Int = 0) {
    if (t.size < 2) return
    val style = JType.mono.copy(fontSize = 10.sp, color = J.textDim)
    Row(Modifier.fillMaxWidth().padding(start = startPad.dp, end = endPad.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(fmtTick(t.first(), key, zone), style = style)
        Text(fmtTick(t[t.size / 2], key, zone), style = style)
        Text(fmtTick(t.last(), key, zone), style = style)
    }
}

// ───────────────────────── one stock ─────────────────────────

@Composable
internal fun StockView(v: JsonObject) {
    val ctx = LocalContext.current
    val zone = remember { ZoneId.systemDefault() }
    val cur = str(v, "currency") ?: "USD"
    val asOf = num(v["asOf"])?.toLong() ?: System.currentTimeMillis()
    val series = remember(v) { StockMath.parseSeries(v) }
    val ranges = remember(v) { StockMath.available(series, asOf, zone) }
    var range by remember(v) { mutableStateOf(if ("1Y" in ranges) "1Y" else ranges.firstOrNull() ?: "1Y") }
    var bench by remember(v) { mutableStateOf(false) }
    val benchName = str(v, "benchmark")
    val pts = remember(v, range) { StockMath.slice(series, range, asOf, zone) }

    StockFrame {
        // Header: who, the price, how it moved today.
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(str(v, "name") ?: str(v, "symbol").orEmpty(), style = JType.title.copy(fontSize = 20.sp, lineHeight = 26.sp))
            Text(listOfNotNull(str(v, "symbol"), str(v, "exchange"), str(v, "sector"), str(v, "industry")).joinToString(" · "), style = JType.caption.copy(color = J.textDim))
        }
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Row(verticalAlignment = Alignment.Bottom) {
                Text(StockMath.money(num(v["price"]) ?: 0.0, cur), style = JType.display.copy(fontSize = 28.sp, lineHeight = 32.sp, fontWeight = FontWeight.SemiBold))
                val ch = num(v["change"])
                val pct = num(v["changePct"])
                if (pct != null) {
                    Spacer(Modifier.width(10.dp))
                    Text(
                        listOfNotNull(ch?.let { (if (it >= 0) "+" else StockMath.MINUS) + StockMath.money(abs(it), cur) }, "(${StockMath.signed(pct, 2)})").joinToString(" ") + " today",
                        style = JType.small.copy(color = tone(pct), fontWeight = FontWeight.Medium),
                        modifier = Modifier.padding(bottom = 3.dp),
                    )
                }
            }
            Text(asOfText(asOf, str(v, "marketState"), zone), style = JType.caption.copy(color = J.textDim))
        }

        // Chart with its ranges.
        if (ranges.isNotEmpty()) {
            RangeChips(ranges, range) { range = it }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                pts?.let { p ->
                    Text(StockMath.signed(p.changePct), style = JType.small.copy(color = tone(p.changePct), fontWeight = FontWeight.SemiBold))
                    if (bench) p.benchPct?.let { Text("  ·  ${benchName ?: "S&P 500"} ${StockMath.signed(it)}", style = JType.caption.copy(color = J.textDim)) }
                }
                Spacer(Modifier.weight(1f))
                if (benchName != null && series.any { it.b != null }) BenchToggle(bench, benchName) { bench = it }
            }
            pts?.let { PriceChart(it, cur, bench, range, benchName ?: "S&P 500", zone) }
        }

        // Returns over each span against the benchmark.
        val returns = arr(v["returns"]).mapNotNull { it as? JsonObject }
        if (returns.isNotEmpty()) {
            Rule()
            returns.chunked(3).forEach { row ->
                Row(Modifier.fillMaxWidth()) {
                    row.forEach { r ->
                        val pct = num(r["pct"])
                        Column(Modifier.weight(1f)) {
                            Text(str(r, "label").orEmpty(), style = JType.mono.copy(fontSize = 11.sp, color = J.textDim))
                            Text(pct?.let { StockMath.signed(it) } ?: "—", style = JType.body.copy(fontSize = 16.sp, color = tone(pct), fontWeight = FontWeight.SemiBold))
                            num(r["bench"])?.let { Text("S&P ${StockMath.signed(it)}", style = JType.caption.copy(fontSize = 11.5.sp, color = J.textDim)) }
                        }
                    }
                    repeat(3 - row.size) { Spacer(Modifier.weight(1f)) }
                }
            }
        }

        // Key stats, two to a row.
        val stats = arr(v["stats"]).mapNotNull { it as? JsonObject }
        if (stats.isNotEmpty()) {
            Rule()
            SectionTitle("Key stats")
            Column {
                stats.chunked(2).forEach { row ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        row.forEach { s ->
                            Column(Modifier.weight(1f)) {
                                Text(str(s, "label").orEmpty(), style = JType.caption.copy(color = J.textDim))
                                Text(str(s, "value").orEmpty(), style = JType.body.copy(fontSize = 15.sp, lineHeight = 20.sp, color = toneOf(str(s, "tone")), fontWeight = FontWeight.SemiBold))
                                str(s, "detail")?.let { Text(it, style = JType.caption.copy(fontSize = 11.5.sp, color = J.textDim)) }
                            }
                        }
                        if (row.size == 1) Spacer(Modifier.weight(1f))
                    }
                    Rule()
                }
            }
        }

        (v["financials"] as? JsonObject)?.let { f ->
            val years = arr(f["years"]).mapNotNull { it as? JsonObject }
            if (years.isNotEmpty()) {
                Rule()
                SectionTitle("Financials", str(f, "note"))
                FinancialBars(years, cur)
            }
        }

        (v["valuation"] as? JsonObject)?.let { Rule(); ValuationTable(v, it) }
        (v["impliedGrowth"] as? JsonObject)?.let { g ->
            Column {
                num(g["pct"])?.let { Text("The price implies about ${"%.1f".format(it)}% free-cash-flow growth a year for 10 years.", style = JType.small.copy(color = J.text)) }
                str(g, "note")?.let { Text(it, style = JType.caption.copy(color = J.textDim)) }
            }
        }

        val bull = arr(v["bull"]).mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
        val bear = arr(v["bear"]).mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
        if (bull.isNotEmpty()) { Rule(); CaseList("▲", "Bull case", J.success, bull) }
        if (bear.isNotEmpty()) { Rule(); CaseList("▼", "Bear case", J.danger, bear) }

        val heads = arr(v["headlines"]).mapNotNull { it as? JsonObject }.filter { str(it, "url") != null }
        val filings = arr(v["filings"]).mapNotNull { it as? JsonObject }.filter { str(it, "url") != null }
        val earnings = v["earnings"] as? JsonObject
        if (heads.isNotEmpty() || filings.isNotEmpty() || earnings != null) {
            Rule()
            SectionTitle("News and events")
            earnings?.let { e ->
                num(e["date"])?.toLong()?.let { ms ->
                    val d = DateTimeFormatter.ofPattern("EEE MMM d").format(Instant.ofEpochMilli(ms).atZone(zone))
                    Text("Next earnings: $d${if (e["estimate"]?.toString() == "true") " (estimated)" else ""}", style = JType.small.copy(color = J.text))
                }
            }
            Column {
                heads.forEachIndexed { i, h ->
                    if (i > 0) Rule()
                    Row(
                        Modifier.fillMaxWidth().pressable({ openUrl(ctx, str(h, "url")!!) }, bounded = true).padding(vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(str(h, "title").orEmpty(), style = JType.small.copy(color = J.text, fontSize = 14.5.sp))
                            val meta = listOfNotNull(str(h, "outlet"), num(h["time"])?.toLong()?.let { StockMath.ago(it, System.currentTimeMillis(), zone) })
                            if (meta.isNotEmpty()) Text(meta.joinToString(" · "), style = JType.caption.copy(color = J.textDim))
                        }
                        Spacer(Modifier.width(10.dp))
                        Icon(JIcons.Link, null, tint = J.textDim, modifier = Modifier.size(14.dp))
                    }
                }
            }
            if (filings.isNotEmpty()) {
                Text("SEC filings", style = JType.caption.copy(color = J.textDim))
                Column {
                    filings.take(5).forEach { fl ->
                        Row(
                            Modifier.fillMaxWidth().pressable({ openUrl(ctx, str(fl, "url")!!) }, bounded = true).padding(vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("${str(fl, "form").orEmpty()} ${shortDate(str(fl, "date"))}", style = JType.small.copy(color = J.accent, fontWeight = FontWeight.Medium), modifier = Modifier.width(110.dp))
                            Text(str(fl, "what").orEmpty(), style = JType.caption.copy(color = J.text), modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }

        val missing = arr(v["missing"]).mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
        if (missing.isNotEmpty()) Text("Couldn't get: ${missing.joinToString(", ")}.", style = JType.caption.copy(color = J.warm))
        str(v, "caption")?.let { Rule(); Text(it, style = JType.caption.copy(color = J.textDim)) }
    }
}

/** "2026-11-23" → "Nov 23". */
private fun shortDate(iso: String?): String = runCatching { DateTimeFormatter.ofPattern("MMM d").format(java.time.LocalDate.parse(iso)) }.getOrDefault(iso.orEmpty())

@Composable
private fun PriceChart(p: StockMath.Pts, cur: String, bench: Boolean, key: String, benchName: String, zone: ZoneId) {
    var active by remember(p) { mutableStateOf<Int?>(null) }
    val measurer = rememberTextMeasurer()
    val n = p.c.size
    val up = p.c.last() >= p.base
    val lineColor = if (up) J.success else J.danger
    val bLine = if (bench) p.benchOnPrice() else null
    val vals = p.c + bLine.orEmpty() + (if (key == "1D") listOf(p.base) else emptyList())
    val ticks = StockMath.ticks(vals.min(), vals.max(), 3)
    val lo = ticks.first()
    val hi = ticks.last()
    val axis = JType.mono.copy(fontSize = 10.sp, color = J.textDim)
    val grid = J.hairline
    val dim = J.textDim
    val text = J.text
    val padRdp = 44

    // The readout: the touched point, or how to get one.
    Row(Modifier.fillMaxWidth().height(20.dp), verticalAlignment = Alignment.CenterVertically) {
        val i = active
        if (i != null) {
            Text(fmtWhen(p.t[i], p.intraday, zone), style = JType.caption.copy(color = J.textDim), modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(StockMath.money(p.c[i], cur), style = JType.small.copy(color = J.text, fontWeight = FontWeight.SemiBold))
            val pct = (p.c[i] / p.base - 1) * 100
            Text("  ${StockMath.signed(pct)}", style = JType.small.copy(color = tone(pct)))
            if (bLine != null && p.b != null) Text("  S&P ${StockMath.signed((p.b[i] / p.b[0] - 1) * 100)}", style = JType.caption.copy(color = J.textDim))
        } else {
            Text("Drag across the chart to read prices", style = JType.caption.copy(color = J.textDim))
        }
    }
    val summary = "Price chart, $key: ${StockMath.money(p.c.first(), cur)} to ${StockMath.money(p.c.last(), cur)}, ${StockMath.signed(p.changePct)}."
    Box {
        Canvas(
            Modifier
                .fillMaxWidth()
                .height(170.dp)
                .semantics { contentDescription = summary }
                .scrub(p, n, 0, padRdp) { active = it },
        ) {
            val padR = padRdp.dp.toPx()
            val w = size.width - padR
            val h = size.height
            val padT = 6.dp.toPx()
            val padB = 6.dp.toPx()
            val ph = h - padT - padB
            fun x(i: Int) = if (n == 1) w / 2 else w * i / (n - 1)
            fun y(v: Double) = (padT + ph - ((v - lo) / (hi - lo)) * ph).toFloat()
            ticks.forEach { t ->
                drawLine(grid, Offset(0f, y(t)), Offset(w, y(t)), 1f)
                label(measurer, if (hi - lo >= 20) StockMath.money(t, cur, whole = true) else StockMath.money(t, cur), axis, size.width, y(t), alignEnd = true)
            }
            if (key == "1D") drawLine(dim, Offset(0f, y(p.base)), Offset(w, y(p.base)), 1.5f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f)))
            bLine?.let { bl ->
                val path = Path()
                bl.forEachIndexed { i, v -> if (i == 0) path.moveTo(x(i), y(v)) else path.lineTo(x(i), y(v)) }
                drawPath(path, dim, style = Stroke(width = 3f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 7f)), cap = StrokeCap.Round))
            }
            val path = Path()
            p.c.forEachIndexed { i, v -> if (i == 0) path.moveTo(x(i), y(v)) else path.lineTo(x(i), y(v)) }
            drawPath(path, lineColor, style = Stroke(width = 4.5f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            active?.let { i ->
                drawLine(text.copy(alpha = 0.45f), Offset(x(i), padT), Offset(x(i), h - padB), 2f)
                bLine?.let { drawCircle(dim, 7f, Offset(x(i), y(it[i]))) }
                drawCircle(lineColor, 9f, Offset(x(i), y(p.c[i])))
            }
        }
    }
    XLabels(p.t, key, zone, endPad = padRdp)
}

@Composable
private fun FinancialBars(years: List<JsonObject>, cur: String) {
    val keys = listOf("revenue" to "Revenue", "netIncome" to "Net income", "fcf" to "Free cash flow").filter { (k, _) -> years.any { num(it[k]) != null } }
    if (keys.isEmpty()) return
    val measurer = rememberTextMeasurer()
    var active by remember(years) { mutableStateOf<Int?>(null) }
    val all = years.flatMap { y -> keys.mapNotNull { num(y[it.first]) } }
    val ticks = StockMath.ticks(minOf(0.0, all.min()), maxOf(0.0, all.max()), 3)
    val lo = ticks.first()
    val hi = ticks.last()
    val axis = JType.mono.copy(fontSize = 10.sp, color = J.textDim)
    val grid = J.hairline
    val hit = J.text.copy(alpha = 0.05f)
    val padLdp = 46

    Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
        keys.forEachIndexed { j, (_, l) ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(width = 10.dp, height = 3.dp).background(SYMBOL_COLORS[j]))
                Spacer(Modifier.width(6.dp))
                Text(l, style = JType.caption.copy(color = J.textDim))
            }
        }
    }
    Row(Modifier.fillMaxWidth().height(20.dp), verticalAlignment = Alignment.CenterVertically) {
        val i = active
        if (i == null) Text("Tap a year for its figures", style = JType.caption.copy(color = J.textDim))
        else {
            Text(str(years[i], "label").orEmpty(), style = JType.caption.copy(color = J.text, fontWeight = FontWeight.SemiBold))
            keys.forEachIndexed { j, (k, _) ->
                Text("   " + (num(years[i][k])?.let { StockMath.big(it, cur) } ?: "—"), style = JType.caption.copy(color = SYMBOL_COLORS[j], fontWeight = FontWeight.Medium))
            }
        }
    }
    val summary = years.joinToString("; ") { y -> str(y, "label").orEmpty() + ": " + keys.joinToString(", ") { (k, l) -> "$l ${num(y[k])?.let { StockMath.big(it, cur) } ?: "n/a"}" } }
    Canvas(
        Modifier
            .fillMaxWidth()
            .height(150.dp)
            .semantics { contentDescription = summary }
            .pointerInput(years) {
                detectTapGestures { o ->
                    val padL = padLdp.dp.toPx()
                    val band = (size.width - padL) / years.size
                    val i = ((o.x - padL) / band).toInt()
                    active = if (i in years.indices && active != i) i else null
                }
            },
    ) {
        val padL = padLdp.dp.toPx()
        val padB = 18.dp.toPx()
        val padT = 6.dp.toPx()
        val ph = size.height - padT - padB
        val pw = size.width - padL
        val band = pw / years.size
        fun y(v: Double) = (padT + ph - ((v - lo) / (hi - lo)) * ph).toFloat()
        ticks.forEach { t ->
            drawLine(grid, Offset(padL, y(t)), Offset(size.width, y(t)), 1f)
            label(measurer, StockMath.big(t, cur), axis, padL - 6.dp.toPx(), y(t), alignEnd = true)
        }
        val groupW = minOf(band * 0.72f, (16.dp.toPx() * keys.size))
        val barW = (groupW - 2f * (keys.size - 1)) / keys.size
        val zero = y(0.0)
        years.forEachIndexed { i, yr ->
            val left = padL + band * i
            if (active == i) drawRect(hit, Offset(left, padT), Size(band, ph))
            val gx = left + (band - groupW) / 2
            keys.forEachIndexed { j, (k, _) ->
                val v = num(yr[k]) ?: return@forEachIndexed
                val top = minOf(y(v), zero)
                drawRoundRect(SYMBOL_COLORS[j], Offset(gx + j * (barW + 2f), top), Size(barW, maxOf(2f, abs(zero - y(v)))), CornerRadius(3f, 3f))
            }
            val raw = str(yr, "label").orEmpty()
            val lbl = if (band < 52.dp.toPx()) raw.replace(Regex("^FY(\\d{2})(\\d{2})$"), "FY$2") else raw
            label(measurer, lbl, if (active == i) axis.copy(color = J.text) else axis, left + band / 2, size.height - padB / 2, center = true)
        }
    }
    // Net margin under each year: one axis per chart, no second scale for percentages.
    val margins = years.map { y -> val ni = num(y["netIncome"]); val r = num(y["revenue"]); if (ni != null && r != null && r != 0.0) ni / r * 100 else null }
    if (margins.any { it != null }) {
        Row(Modifier.fillMaxWidth().padding(start = padLdp.dp)) {
            margins.forEach { m ->
                Text(
                    m?.let { (if (it < 0) StockMath.MINUS else "") + "${abs(it).roundToInt()}%" } ?: "—",
                    style = JType.caption.copy(color = if (m != null && m < 0) J.danger else J.text, fontWeight = FontWeight.Medium),
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        Text("Net margin", style = JType.caption.copy(color = J.textDim), modifier = Modifier.padding(start = padLdp.dp))
    }
}

@Composable
private fun ValuationTable(v: JsonObject, val0: JsonObject) {
    val sym = str(v, "symbol").orEmpty()
    val allPeers = arr(val0["peers"]).mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
    val peers = allPeers.take(2) // a phone fits two; the note names them all
    val rows = arr(val0["rows"]).mapNotNull { it as? JsonObject }
    val anyPast = rows.any { num(it["median"]) != null }
    SectionTitle("Valuation")
    Column {
        @Composable
        fun RowScope.Cell(s: String, w: Float, style: TextStyle, end: Boolean = true) =
            Text(s, style = style, textAlign = if (end) TextAlign.End else TextAlign.Start, modifier = Modifier.weight(w), maxLines = 1, overflow = TextOverflow.Ellipsis)
        val head = JType.mono.copy(fontSize = 11.sp, color = J.textDim, fontWeight = FontWeight.SemiBold)
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
            Cell("", 1.25f, head, end = false)
            Cell(sym, 0.85f, head)
            if (anyPast) Cell("Past med", 1f, head)
            peers.forEach { Cell(it, 0.85f, head) }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairlineStrong))
        rows.forEach { r ->
            val unit = str(r, "unit")
            val now = num(r["now"])
            val med = num(r["median"])
            val better = str(r, "better")
            // Cheaper than its own past: green; dearer: red; colour only when there is a comparison.
            val vsPast = if (now != null && med != null && better != null) (if (better == "low") now < med else now > med) else null
            Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Cell(str(r, "label").orEmpty(), 1.25f, JType.small.copy(color = J.textDim, fontSize = 13.sp), end = false)
                Cell(StockMath.multiple(now, unit), 0.85f, JType.small.copy(color = J.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold))
                if (anyPast) Cell(med?.let { StockMath.multiple(it, unit) } ?: "—", 1f, JType.small.copy(color = when (vsPast) { true -> J.success; false -> J.danger; null -> J.textDim }, fontSize = 13.sp))
                val pv = arr(r["peers"])
                peers.indices.forEach { i -> Cell(StockMath.multiple(num(pv.getOrNull(i)), unit), 0.85f, JType.small.copy(color = J.textDim, fontSize = 13.sp)) }
            }
            Rule()
        }
    }
    val note = listOfNotNull(
        str(val0, "history")?.let { "Past: $it; green is cheaper than its median." },
        allPeers.takeIf { it.isNotEmpty() }?.let { "Peers: ${it.joinToString(", ")}." },
    )
    if (note.isNotEmpty()) Text(note.joinToString(" "), style = JType.caption.copy(color = J.textDim))
}

@Composable
private fun CaseList(mark: String, title: String, color: Color, items: List<String>) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(mark, style = JType.caption.copy(color = color, fontSize = 11.sp))
            Spacer(Modifier.width(6.dp))
            Text(title, style = JType.section.copy(fontSize = 14.sp))
        }
        items.forEach { s ->
            Row {
                Text("•", style = JType.small.copy(color = J.textDim), modifier = Modifier.width(14.dp))
                Text(s, style = JType.small.copy(color = J.text))
            }
        }
    }
}

// ───────────────────────── 2–4 side by side ─────────────────────────

@Composable
internal fun StocksView(v: JsonObject) {
    val zone = remember { ZoneId.systemDefault() }
    val items = arr(v["items"]).mapNotNull { it as? JsonObject }
    if (items.isEmpty()) return
    val ranges = remember(v) { StockMath.COMPARE_RANGES.filter { StockMath.compare(v, it, zone) != null } }
    var range by remember(v) { mutableStateOf(if ("1Y" in ranges) "1Y" else ranges.firstOrNull() ?: "1Y") }
    var bench by remember(v) { mutableStateOf(false) }
    val benchName = str(v, "benchmark")
    val d = remember(v, range) { StockMath.compare(v, range, zone) }
    val syms = items.map { str(it, "symbol").orEmpty() }

    StockFrame {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            items.forEachIndexed { k, it ->
                val pct = num(it["changePct"])
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(width = 10.dp, height = 3.dp).background(SYMBOL_COLORS[k % 4]))
                        Spacer(Modifier.width(5.dp))
                        Text(syms[k], style = JType.mono.copy(fontSize = 12.sp, color = SYMBOL_COLORS[k % 4], fontWeight = FontWeight.SemiBold))
                    }
                    Text(str(it, "name").orEmpty(), style = JType.caption.copy(color = J.textDim), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(StockMath.money(num(it["price"]) ?: 0.0, str(it, "currency") ?: "USD"), style = JType.body.copy(fontSize = 16.sp, fontWeight = FontWeight.SemiBold))
                    pct?.let { p -> Text("${StockMath.signed(p, 2)} today", style = JType.caption.copy(color = tone(p))) }
                }
            }
        }
        if (d != null) {
            RangeChips(ranges, range) { range = it }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Change since the start of the range", style = JType.caption.copy(color = J.textDim), modifier = Modifier.weight(1f))
                if (benchName != null && d.b != null) BenchToggle(bench, benchName) { bench = it }
            }
            CompareChart(d, syms, if (bench) d.b else null, range, zone)
        }

        // The metrics, by section; the best value in a row marked and bold.
        val metrics = arr(v["metrics"]).mapNotNull { it as? JsonObject }
        if (metrics.isNotEmpty()) {
            Rule()
            Column {
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                    Spacer(Modifier.weight(1.4f))
                    syms.forEachIndexed { k, s ->
                        Text(s, style = JType.mono.copy(fontSize = 11.sp, color = SYMBOL_COLORS[k % 4], fontWeight = FontWeight.SemiBold), textAlign = TextAlign.End, modifier = Modifier.weight(1f))
                    }
                }
                var section: String? = null
                metrics.forEach { m ->
                    val sec = str(m, "section")
                    if (sec != null && sec != section) {
                        section = sec
                        Text(sec, style = JType.section.copy(fontSize = 13.sp), modifier = Modifier.padding(top = 12.dp, bottom = 4.dp))
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(J.hairline))
                    val best = num(m["best"])?.toInt()
                    val vals = arr(m["values"])
                    Row(Modifier.fillMaxWidth().padding(vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(str(m, "label").orEmpty(), style = JType.small.copy(fontSize = 13.sp, color = J.textDim), modifier = Modifier.weight(1.4f))
                        syms.indices.forEach { k ->
                            val s = (vals.getOrNull(k) as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.content ?: "—"
                            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                                if (best == k) {
                                    Box(Modifier.size(6.dp).clip(CircleShape).background(J.accent))
                                    Spacer(Modifier.width(5.dp))
                                }
                                Text(s, style = JType.small.copy(fontSize = 13.sp, color = J.text, fontWeight = if (best == k) FontWeight.Bold else FontWeight.Normal), maxLines = 1)
                            }
                        }
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(6.dp).clip(CircleShape).background(J.accent))
                Spacer(Modifier.width(6.dp))
                Text("best in its row", style = JType.caption.copy(color = J.textDim))
            }
        }
        val missing = arr(v["missing"]).mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
        if (missing.isNotEmpty()) Text("Couldn't get: ${missing.joinToString(", ")}.", style = JType.caption.copy(color = J.warm))
        str(v, "caption")?.let { Text(it, style = JType.caption.copy(color = J.textDim)) }
    }
}

@Composable
private fun CompareChart(d: StockMath.Compare, syms: List<String>, b: List<Double?>?, key: String, zone: ZoneId) {
    var active by remember(d) { mutableStateOf<Int?>(null) }
    val measurer = rememberTextMeasurer()
    val n = d.t.size
    val vals = (d.lines.flatten() + b.orEmpty()).filterNotNull()
    if (vals.isEmpty()) return
    val ticks = StockMath.ticks(minOf(0.0, vals.min()), maxOf(0.0, vals.max()), 3)
    val lo = ticks.first()
    val hi = ticks.last()
    val axis = JType.mono.copy(fontSize = 10.sp, color = J.textDim)
    val grid = J.hairline
    val zeroC = J.hairlineStrong
    val dim = J.textDim
    val text = J.text
    val padLdp = 44
    val padRdp = 44

    Row(Modifier.fillMaxWidth().height(20.dp), verticalAlignment = Alignment.CenterVertically) {
        val i = active
        if (i == null) Text("Drag across the chart to compare a day", style = JType.caption.copy(color = J.textDim))
        else {
            Text(fmtWhen(d.t[i], false, zone).substringBeforeLast(","), style = JType.caption.copy(color = J.textDim))
            d.lines.forEachIndexed { k, l ->
                Text("  ${syms[k]} ${l[i]?.let { StockMath.signed(it) } ?: "—"}", style = JType.caption.copy(color = SYMBOL_COLORS[k % 4], fontWeight = FontWeight.SemiBold), maxLines = 1)
            }
        }
    }
    val summary = "Performance since the start of $key: " + syms.mapIndexed { k, s -> "$s ${d.lines[k].lastOrNull { it != null }?.let { StockMath.signed(it) } ?: "n/a"}" }.joinToString(", ")
    Canvas(
        Modifier
            .fillMaxWidth()
            .height(180.dp)
            .semantics { contentDescription = summary }
            .scrub(d, n, padLdp, padRdp) { active = it },
    ) {
        val padL = padLdp.dp.toPx()
        val padR = padRdp.dp.toPx()
        val padT = 6.dp.toPx()
        val ph = size.height - padT * 2
        val pw = size.width - padL - padR
        fun x(i: Int) = padL + if (n == 1) pw / 2 else pw * i / (n - 1)
        fun y(v: Double) = (padT + ph - ((v - lo) / (hi - lo)) * ph).toFloat()
        ticks.forEach { t ->
            drawLine(if (t == 0.0) zeroC else grid, Offset(padL, y(t)), Offset(padL + pw, y(t)), if (t == 0.0) 2f else 1f)
            label(measurer, StockMath.signed(t, 0), axis, padL - 6.dp.toPx(), y(t), alignEnd = true)
        }
        fun line(l: List<Double?>, color: Color, stroke: Stroke) {
            val path = Path()
            var on = false
            l.forEachIndexed { i, v -> if (v == null) on = false else { if (on) path.lineTo(x(i), y(v)) else path.moveTo(x(i), y(v)); on = true } }
            drawPath(path, color, style = stroke)
        }
        b?.let { line(it, dim, Stroke(width = 3f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 7f)))) }
        // End labels: identity never rests on colour alone. Nudged apart when two lines end close together.
        val ends = d.lines.mapIndexed { k, l -> k to l.lastOrNull { it != null } }.filter { it.second != null }.sortedBy { -it.second!! }
        val gap = 13.dp.toPx()
        var lastY = -1e9f
        ends.forEach { (k, v) ->
            line(d.lines[k], SYMBOL_COLORS[k % 4], Stroke(width = 4f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            val yy = maxOf(y(v!!), lastY + gap)
            lastY = yy
            label(measurer, syms[k], axis.copy(color = SYMBOL_COLORS[k % 4], fontWeight = FontWeight.SemiBold), padL + pw + 6.dp.toPx(), yy)
        }
        active?.let { i ->
            drawLine(text.copy(alpha = 0.45f), Offset(x(i), padT), Offset(x(i), padT + ph), 2f)
            d.lines.forEachIndexed { k, l -> l[i]?.let { drawCircle(SYMBOL_COLORS[k % 4], 8f, Offset(x(i), y(it))) } }
        }
    }
    XLabels(d.t, key, zone, startPad = padLdp, endPad = padRdp)
}
