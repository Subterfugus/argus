package dev.jarvis.app.ui.components

import dev.jarvis.app.ui.theme.OrbPalettes
import dev.jarvis.app.ui.theme.Scenes
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.roundToInt

class OrbTest {
    private fun repoFile(path: String): File? =
        listOf(File("../../$path"), File("../$path"), File(path)).firstOrNull { it.isFile }

    @Test
    fun shaderDeclaresEveryUniformTheRendererSets() {
        for (u in ORB_UNIFORMS) assertTrue("missing $u", Regex("""uniform float\d? $u;""").containsMatchIn(ORB_AGSL))
    }

    @Test
    fun shaderBodyMatchesTheDesktop() {
        // The AGSL port differs from desktop/src/orb/shader.ts only mechanically (types, entry point). Every
        // tuned constant of the desktop's main() must appear in the port, so a retune there fails here.
        val desktop = repoFile("desktop/src/orb/shader.ts")?.readText() ?: return
        val main = desktop.substringAfter("void main(){").substringBefore("gl_FragColor")
        val numbers = Regex("""\d+\.\d+""").findAll(main).map { it.value }.toSet()
        val port = ORB_AGSL.substringAfter("half4 main(")
        for (n in numbers) assertTrue("desktop constant $n not in the port", port.contains(n))
    }

    @Test
    fun palettesMatchTheDesktop() {
        val src = repoFile("desktop/src/orb/palettes.ts")?.readText() ?: return
        val rows = Regex("""id: "(\w+)".*?accent: hex\("#([0-9a-f]{6})"\), deep: \[([\d., ]+)]""").findAll(src).toList()
        assertEquals(rows.size, OrbPalettes.all.size)
        for (m in rows) {
            val (id, hex, deep) = m.destructured
            val p = OrbPalettes.of(id)
            assertEquals(id, p.id)
            val rgb = listOf(p.accent.red, p.accent.green, p.accent.blue).joinToString("") { "%02x".format((it * 255).roundToInt()) }
            assertEquals("$id accent", hex, rgb)
            val d = deep.split(",").map { it.trim().toFloat() }
            listOf(p.deep.red, p.deep.green, p.deep.blue).zip(d).forEach { (a, b) -> assertTrue("$id deep", abs(a - b) < 0.004f) }
        }
    }

    @Test
    fun unknownPaletteIsIce() {
        assertEquals("ice", OrbPalettes.of(null).id)
        assertEquals("ice", OrbPalettes.of("plaid").id)
    }

    @Test
    fun accentFollowsTheSphereAndVoidStaysFlat() {
        val p = Scenes.compose("void", "ember")
        assertEquals(OrbPalettes.of("ember").accent, p.accent)
        assertTrue(p.glow.alpha == 0f)
        assertTrue(Scenes.compose("sakura", "aurora").glow.alpha > 0f)
    }

    private fun settle(d: OrbDriver, inp: Inputs, reduced: Boolean = false, seconds: Float = 3f) {
        var t = 0L
        repeat((seconds * 60).toInt()) { t += 16_666_667L; d.step(inp, 1f / 60f, t, reduced, 0L) }
    }

    @Test
    fun stateParametersGlideToTheirTargets() {
        val d = OrbDriver(OrbPalettes.of("ice"))
        settle(d, Inputs(OrbState.THINKING, 0f, false, OrbPalettes.of("rose")))
        assertEquals(OrbState.THINKING.swirl, d.swirl, 0.01f)
        assertEquals(OrbPalettes.of("rose").accent.red, d.accent[0], 0.01f)
        assertEquals(0f, d.level, 0.01f)
    }

    @Test
    fun levelOnlyMovesTheOrbWhileItListensOrSpeaks() {
        val d = OrbDriver(OrbPalettes.of("ice"))
        settle(d, Inputs(OrbState.IDLE, 0.9f, false, OrbPalettes.of("ice")))
        assertEquals(0f, d.level, 0.01f)
        settle(d, Inputs(OrbState.LISTENING, 0.9f, false, OrbPalettes.of("ice")))
        assertEquals(0.9f, d.level, 0.02f)
    }

    @Test
    fun reducedMotionHoldsTheDialStill() {
        val d = OrbDriver(OrbPalettes.of("ice"))
        settle(d, Inputs(OrbState.THINKING, 0f, false, OrbPalettes.of("ice")), reduced = true)
        assertEquals(0f, d.sweep, 0f)
        assertEquals(0f, d.counter, 0f)
        assertEquals(0f, d.tickLevel, 0.001f)
    }
}
