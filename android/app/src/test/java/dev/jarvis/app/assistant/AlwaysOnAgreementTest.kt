package dev.jarvis.app.assistant

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The phone's port of the always-on filter agrees with the desktop's on ~2,800 generated utterances and contexts
 * (src/test/resources/alwayson-agreement.tsv: the desktop's own verdicts, which core/test/props/voice-calls-alwayson
 * re-checks against core/src/voice/alwayson.ts, so a change on either side shows up as a failure here or there).
 */
class AlwaysOnAgreementTest {
    private fun rows(): List<List<String>> {
        val stream = javaClass.classLoader!!.getResourceAsStream("alwayson-agreement.tsv") ?: error("alwayson-agreement.tsv is missing")
        return stream.bufferedReader(Charsets.UTF_8).readLines().filter { it.isNotEmpty() && !it.startsWith("#") }.map { it.split("\t") }
    }

    @Test
    fun verdictsMatchTheDesktop() {
        val wrong = mutableListOf<String>()
        var n = 0
        for (r in rows().filter { it[0] == "V" }) {
            val flags = r[3]
            val ctx = AlwaysOn.Context(
                named = flags[0] == '1',
                allowLone = flags[1] == '1',
                replying = flags[2] == '1',
                recent = flags[3] == '1',
                topic = if (r[4].isEmpty()) emptyList() else r[4].split(" | "),
            )
            val v = AlwaysOn.verdict(r[5], ctx)
            n++
            if ((if (v.take) "1" else "0") != r[1] || v.why != r[2]) wrong += "\"${r[5]}\" $flags: desktop ${r[1]}/${r[2]}, phone ${if (v.take) 1 else 0}/${v.why}"
        }
        assertEquals("${wrong.size} of $n differ:\n" + wrong.take(20).joinToString("\n"), 0, wrong.size)
    }

    @Test
    fun modeCommandsMatchTheDesktop() {
        val wrong = mutableListOf<String>()
        for (r in rows().filter { it[0] == "C" }) {
            val got = when (AlwaysOn.command(r[3], r[2])) {
                AlwaysOn.Mode.ON -> "on"
                AlwaysOn.Mode.OFF -> "off"
                null -> "-"
            }
            if (got != r[1]) wrong += "\"${r[3]}\" (${r[2]}): desktop ${r[1]}, phone $got"
        }
        assertEquals("${wrong.size} differ:\n" + wrong.take(20).joinToString("\n"), 0, wrong.size)
    }
}
