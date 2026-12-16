package dev.jarvis.app.ui.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

class StockMathTest {
    private val zone = ZoneId.of("America/New_York")
    private val day = 86_400L

    /** A daily year: one close a day from 2025-11-24, 100 → 100 + i. Benchmark 50 → 50 + i/2. */
    private fun visual(asOf: LocalDate = LocalDate.of(2026, 11, 24)): JsonObject {
        val start = LocalDate.of(2025, 11, 24).atStartOfDay(zone).plusHours(16).toEpochSecond()
        val n = 366
        val t = (0 until n).joinToString(",")
        val c = (0 until n).joinToString(",") { "${100 + it}" }
        val b = (0 until n).joinToString(",") { "${50 + it / 2.0}" }
        val asOfMs = asOf.atStartOfDay(zone).plusHours(16).toInstant().toEpochMilli()
        return Json.parseToJsonElement(
            """{"kind":"stock","asOf":$asOfMs,"series":[
              {"range":"1D","start":${start + 365 * day},"step":60,"t":[0,5,10],"c":[499,501,503],"prevClose":500},
              {"range":"1Y","start":$start,"step":$day,"t":[$t],"c":[$c],"b":[$b]},
              {"range":"5Y","start":0,"step":604800,"t":[0],"c":[1]}
            ]}""",
        ) as JsonObject
    }

    @Test
    fun rangesComeFromTheSeriesThereAre() {
        val v = visual()
        val s = StockMath.parseSeries(v)
        // 5Y has one point, so it is dropped; 5D isn't in the visual.
        assertEquals(listOf("1D", "1M", "6M", "YTD", "1Y"), StockMath.available(s, StockMath.num(v["asOf"])!!.toLong(), zone))
    }

    @Test
    fun oneDayIsMeasuredFromYesterdaysClose() {
        val v = visual()
        val p = StockMath.slice(StockMath.parseSeries(v), "1D", StockMath.num(v["asOf"])!!.toLong(), zone)!!
        assertEquals(500.0, p.base, 0.0)
        assertEquals(0.6, p.changePct, 1e-9)
        assertTrue(p.intraday)
    }

    @Test
    fun aMonthIsCutFromTheYearKeepingOnePointBeforeTheCut() {
        val v = visual()
        val asOf = StockMath.num(v["asOf"])!!.toLong()
        val p = StockMath.slice(StockMath.parseSeries(v), "1M", asOf, zone)!!
        // 2026-10-24 is day 334 of the series; the point before it (333) is the base.
        assertEquals(433.0, p.c.first(), 0.0)
        assertEquals(465.0, p.c.last(), 0.0)
        assertEquals((465.0 / 433 - 1) * 100, p.changePct, 1e-9)
        // The benchmark overlay starts where the price starts.
        assertEquals(433.0, p.benchOnPrice()!!.first(), 1e-9)
        val ytd = StockMath.slice(StockMath.parseSeries(v), "YTD", asOf, zone)!!
        assertEquals(LocalDate.of(2025, 12, 31), java.time.Instant.ofEpochSecond(ytd.t.first()).atZone(zone).toLocalDate())
    }

    @Test
    fun compareLinesStartAtZeroAndWaitForAStockToTrade() {
        val v = Json.parseToJsonElement(
            """{"kind":"stocks","asOf":${LocalDate.of(2026, 11, 24).atStartOfDay(zone).toInstant().toEpochMilli()},"series":[
              {"range":"1Y","start":${LocalDate.of(2025, 11, 24).atStartOfDay(zone).toEpochSecond()},"step":$day,"t":[0,1,2,3],
               "lines":[[10,11,12,15],[null,20,30,40]],"b":[100,100,110,120]}]}""",
        ) as JsonObject
        val d = StockMath.compare(v, "1Y", zone)!!
        assertEquals(listOf(0.0, 10.0, 20.0, 50.0), d.lines[0].map { it!!.let { x -> Math.round(x * 1e6) / 1e6 } })
        assertEquals(listOf(null, 0.0, 50.0, 100.0), d.lines[1])
        assertEquals(20.0, d.b!!.last()!!, 1e-9)
        assertNull(StockMath.compare(v, "5Y", zone))
    }

    @Test
    fun formats() {
        assertEquals("$400B", StockMath.big(400e9, "USD"))
        assertEquals("$3.69T", StockMath.big(3.69e12, "USD"))
        assertEquals("$2.5B", StockMath.big(2.5e9, "USD"))
        assertEquals("−$680M", StockMath.big(-680e6, "USD"))
        assertEquals("12.3B SEK", StockMath.big(12.3e9, "SEK"))
        assertEquals("$152.61", StockMath.money(152.61, "USD"))
        assertEquals("$1,235", StockMath.money(1234.6, "USD"))
        assertEquals("+7.2%", StockMath.signed(7.2))
        assertEquals("−16.4%", StockMath.signed(-16.4))
        assertEquals("+384%", StockMath.signed(384.4))
        assertEquals("16.4×", StockMath.multiple(16.4, "x"))
        assertEquals("4.0%", StockMath.multiple(4.0, "%"))
        assertEquals("—", StockMath.multiple(null, "x"))
    }

    @Test
    fun ticksAreRoundAndCoverTheData() {
        val t = StockMath.ticks(124.5, 243.37, 3)
        assertEquals(listOf(100.0, 150.0, 200.0, 250.0), t)
        assertNotNull(StockMath.ticks(5.0, 5.0))
    }

    @Test
    fun ticksHoldBillions() {
        // Revenue in dollars: the old rounding overflowed a Long and capped every tick at ~$922M.
        val t = StockMath.ticks(0.0, 216e9, 3)
        assertEquals(0.0, t.first(), 0.0)
        assert(t.last() >= 216e9) { "top tick ${t.last()} is below the data" }
    }
}
