package dev.jarvis.app.ui.theme

import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ScenesTest {
    @Test
    fun unknownAndMissingScenesAreVoid() {
        assertSame(Scenes.void, Scenes.of(null))
        assertSame(Scenes.void, Scenes.of("nebula-9000"))
        assertSame(Scenes.void, Scenes.of("void"))
    }

    @Test
    fun voidKeepsThe12Look() {
        val v = Scenes.void
        assertEquals(Color(0xFF0A0B0D), v.bg)
        assertEquals(Color(0xFF111317), v.surface)
        assertEquals(Color(0xFF8FD3FF), v.accent)
        assertEquals(Color(0x248FD3FF), v.accentDim)
        assertTrue(v.glow.alpha == 0f)
        assertTrue(v.backdrop.alpha == 0f)
    }

    @Test
    fun everyDesktopSceneHasAPalette() {
        for (id in Scenes.ids.drop(1)) {
            val p = Scenes.of(id)
            assertTrue("$id should not be void", p != Scenes.void)
            assertTrue("$id glows", p.glow.alpha > 0.5f)
        }
        assertEquals(Color(0xFFFF8FBB), Scenes.of("sakura").accent)
        assertEquals(Color(0xFF7CF2C8), Scenes.of("aurora").accent)
        assertEquals(Color(0xFFA9D8FF), Scenes.of("frost").accent)
        assertEquals(Color(0xFFFFA463), Scenes.of("embers").accent)
        assertEquals(Color(0xFFB49DFF), Scenes.of("deepspace").accent)
    }

    @Test
    fun lerpEndsOnTarget() {
        val end = Palette.lerp(Scenes.void, Scenes.embers, 1f)
        assertEquals(Scenes.embers.bg, end.bg)
        assertEquals(Scenes.embers.accent, end.accent)
        assertEquals(Scenes.embers.backdropAt, end.backdropAt)
        val start = Palette.lerp(Scenes.void, Scenes.embers, 0f)
        assertEquals(Scenes.void.bg, start.bg)
    }
}
