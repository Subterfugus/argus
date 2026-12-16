package dev.jarvis.app.ui.chat

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow

/*
 * The stock widgets' arithmetic (protocol StockVisual / StocksVisual), kept free of Compose so it is unit-tested:
 * cutting 1M/6M/YTD out of the daily year (as the desktop's Stock.tsx does), normalising the compare lines, axis
 * ticks and the number formats. The visual is a snapshot: everything is already in it, nothing is fetched.
 */
object StockMath {
    const val MINUS = "−"

    /** One price history from the visual: `t` are offsets, a point's time is start + t·step (unix seconds). */
    data class Series(val range: String, val start: Long, val step: Long, val t: List<Long>, val c: List<Double>, val b: List<Double>?, val prevClose: Double?) {
        fun times(): List<Long> = t.map { start + it * step }
    }

    /** A range ready to draw: times (unix s), closes, the benchmark, and the base its change is measured from. */
    data class Pts(val t: List<Long>, val c: List<Double>, val b: List<Double>?, val base: Double, val intraday: Boolean) {
        val changePct: Double get() = (c.last() / base - 1) * 100
        val benchPct: Double? get() = b?.takeIf { it.size >= 2 && it.first() != 0.0 }?.let { (it.last() / it.first() - 1) * 100 }
        /** The benchmark rescaled to start where the price starts, for the overlay. */
        fun benchOnPrice(): List<Double>? = b?.takeIf { it.isNotEmpty() && it.first() != 0.0 }?.let { bb -> bb.map { it / bb.first() * c.first() } }
    }

    val RANGES = listOf("1D", "5D", "1M", "6M", "YTD", "1Y", "5Y")
    val COMPARE_RANGES = listOf("1M", "6M", "YTD", "1Y", "5Y")

    fun parseSeries(v: JsonObject?): List<Series> = arr(v?.get("series")).mapNotNull { e ->
        val o = e as? JsonObject ?: return@mapNotNull null
        val range = str(o, "range") ?: return@mapNotNull null
        val t = arr(o["t"]).mapNotNull { num(it)?.toLong() }
        val c = arr(o["c"]).mapNotNull { num(it) }
        if (t.size != c.size || t.size < 2) return@mapNotNull null
        val b = arr(o["b"]).map { num(it) }.takeIf { it.size == c.size && it.all { x -> x != null } }?.map { it!! }
        Series(range, num(o["start"])?.toLong() ?: 0, num(o["step"])?.toLong() ?: 86_400, t, c, b, num(o["prevClose"]))
    }

    /** The first day a 1M / 6M / YTD range starts on, in the phone's zone. */
    fun cutFor(key: String, asOfMs: Long, zone: ZoneId): Long? {
        val now = ZonedDateTime.ofInstant(Instant.ofEpochMilli(asOfMs), zone).toLocalDate()
        val day = when (key) {
            "YTD" -> now.withDayOfYear(1)
            "1M" -> now.minusMonths(1)
            "6M" -> now.minusMonths(6)
            else -> return null
        }
        return day.atStartOfDay(zone).toEpochSecond()
    }

    /** Cut a range out of the series: 1M/6M/YTD from the daily year, keeping one point before the cut as the base. */
    fun slice(series: List<Series>, key: String, asOfMs: Long, zone: ZoneId = ZoneId.systemDefault()): Pts? {
        val src = series.firstOrNull { it.range == when (key) { "1D" -> "1D"; "5D" -> "5D"; "5Y" -> "5Y"; else -> "1Y" } } ?: return null
        var t = src.times()
        var c = src.c
        var b = src.b
        val cut = cutFor(key, asOfMs, zone)
        if (cut != null) {
            var i = t.indexOfFirst { it >= cut }
            if (i < 0) return null
            if (i > 0) i -= 1
            t = t.drop(i)
            c = c.drop(i)
            b = b?.drop(i)
        }
        if (c.size < 2) return null
        val base = if (key == "1D" && src.prevClose != null) src.prevClose else c.first()
        return Pts(t, c, b, base, key == "1D" || key == "5D")
    }

    /** The ranges this visual has data for, in button order. */
    fun available(series: List<Series>, asOfMs: Long, zone: ZoneId = ZoneId.systemDefault()): List<String> = RANGES.filter { slice(series, it, asOfMs, zone) != null }

    /** The compare widget's lines for a range, each as % change from its own first price (null before it traded). */
    data class Compare(val t: List<Long>, val lines: List<List<Double?>>, val b: List<Double?>?)

    fun compare(v: JsonObject, key: String, zone: ZoneId = ZoneId.systemDefault()): Compare? {
        val want = if (key == "5Y") "5Y" else "1Y"
        val s = arr(v["series"]).mapNotNull { it as? JsonObject }.firstOrNull { str(it, "range") == want } ?: return null
        val start = num(s["start"])?.toLong() ?: return null
        val step = num(s["step"])?.toLong() ?: 86_400
        val t = arr(s["t"]).mapNotNull { num(it)?.toLong() }.map { start + it * step }
        if (t.size < 2) return null
        val cut = cutFor(key, num(v["asOf"])?.toLong() ?: (t.last() * 1000), zone)
        val i0 = if (cut == null) 0 else (t.indexOfFirst { it >= cut } - 1).coerceAtLeast(0)
        fun norm(l: List<Double?>): List<Double?> {
            val part = l.drop(i0)
            val base = part.firstOrNull { it != null }
            return part.map { x -> if (x == null || base == null || base == 0.0) null else (x / base - 1) * 100 }
        }
        val lines = arr(s["lines"]).map { l -> norm(arr(l).map { num(it) }) }
        val b = (s["b"] as? JsonArray)?.let { bb -> norm(bb.map { num(it) }) }
        return Compare(t.drop(i0), lines, b)
    }

    // ── axis ──

    fun niceStep(range: Double, target: Int): Double {
        val raw = range / target.coerceAtLeast(1)
        val mag = 10.0.pow(floor(log10(raw)))
        val f = raw / mag
        return (if (f <= 1) 1.0 else if (f <= 2) 2.0 else if (f <= 2.5) 2.5 else if (f <= 5) 5.0 else 10.0) * mag
    }

    /** Round ticks covering lo..hi: the axis runs from the first to the last. */
    fun ticks(lo0: Double, hi0: Double, n: Int = 3): List<Double> {
        var lo = lo0
        var hi = hi0
        if (lo == hi) { lo -= 1; hi += 1 }
        val step = niceStep(hi - lo, n)
        val y0 = floor(lo / step) * step
        val y1 = ceil(hi / step) * step
        val out = mutableListOf<Double>()
        var x = y0
        // Round off the float drift without Math.round, which tops out at Long.MAX: billions times 1e10 overflowed
        // and every tick above ~$922M came out as $922M (the financial bars ran off the chart).
        while (x <= y1 + step / 2) { out += java.math.BigDecimal(x).setScale(10, java.math.RoundingMode.HALF_UP).toDouble(); x += step }
        return out
    }

    // ── formats ──

    private val SYM = mapOf("USD" to "$", "EUR" to "€", "GBP" to "£", "JPY" to "¥")

    fun signed(n: Double, d: Int = 1): String = (if (n >= 0) "+" else MINUS) + "%.${if (abs(n) >= 100) 0 else d}f".format(abs(n)) + "%"

    /** A price: two decimals under 1,000, none above ("$152.61", "$1,234"). */
    fun money(n: Double, cur: String, whole: Boolean = false): String {
        val sym = SYM[cur]
        val digits = if (whole || abs(n) >= 1000) 0 else 2
        val body = "%,.${digits}f".format(abs(n))
        return (if (n < 0) MINUS else "") + (sym?.let { it + body } ?: "$body $cur")
    }

    /** Big money, compact: $3.69T, $216B, $680M ("400" stays 400: only zeros after a point are dropped). */
    fun big(n: Double, cur: String): String {
        val a = abs(n)
        val (d, u) = when { a >= 1e12 -> 1e12 to "T"; a >= 1e9 -> 1e9 to "B"; a >= 1e6 -> 1e6 to "M"; else -> 1.0 to "" }
        val v = a / d
        var s = "%.${if (v >= 100) 0 else if (v >= 10) 1 else 2}f".format(v)
        if (s.contains('.')) s = s.trimEnd('0').trimEnd('.')
        val sym = SYM[cur]
        return (if (n < 0) MINUS else "") + (sym ?: "") + s + u + (if (sym == null) " $cur" else "")
    }

    fun multiple(n: Double?, unit: String?): String = when {
        n == null -> "—"
        unit == "%" -> (if (n < 0) MINUS else "") + "%.1f".format(abs(n)) + "%"
        else -> "%.${if (n >= 100) 0 else 1}f".format(n) + "×"
    }

    /** "8 min ago", "3 h ago", else "Nov 23". */
    fun ago(ms: Long, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        val m = Math.round((nowMs - ms) / 60_000.0)
        if (m < 60) return "${m.coerceAtLeast(1)} min ago"
        if (m < 48 * 60) return "${Math.round(m / 60.0)} h ago"
        return java.time.format.DateTimeFormatter.ofPattern("MMM d").format(Instant.ofEpochMilli(ms).atZone(zone))
    }

    // ── lenient JSON (the phone ignores what it doesn't know) ──

    internal fun arr(e: JsonElement?): List<JsonElement> = (e as? JsonArray)?.toList().orEmpty()
    internal fun num(e: JsonElement?): Double? = (e as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.toDoubleOrNull()
    internal fun str(o: JsonObject?, k: String): String? = (o?.get(k) as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content?.takeIf { it.isNotBlank() }
}
