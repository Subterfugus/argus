package dev.jarvis.app.ui.theme

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.tween
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.jarvis.app.R

/**
 * One theme ("scene") of the app: the desktop's Settings › Appearance › Theme, mirrored from
 * desktop/src/styles/scenes.css. [glow] is the accent haze around inputs and your messages
 * (transparent for "void", which keeps the original look); [backdrop] is the scene's ambient
 * light, centred at [backdropAt] (fractions of the screen) with [backdropRadius] × the width.
 */
data class Palette(
    val bg: Color,
    val surface: Color,
    val surface2: Color,
    val elevated: Color,
    val hairline: Color,
    val hairlineStrong: Color,
    val text: Color,
    val textDim: Color,
    val textFaint: Color,
    val accent: Color,
    val accentDim: Color,
    val glow: Color,
    val backdrop: Color,
    val backdropAt: Offset,
    val backdropRadius: Float,
    /** The scene's deepest colour (desktop --scene-void): Home's backdrop, and what surfaces are mixed from. */
    val void: Color = bg,
    /** Small readable secondary text (desktop --text-quiet); textFaint is for decoration only. */
    val textQuiet: Color = textDim,
) {
    companion object {
        fun lerp(a: Palette, b: Palette, t: Float): Palette = Palette(
            bg = lerp(a.bg, b.bg, t),
            surface = lerp(a.surface, b.surface, t),
            surface2 = lerp(a.surface2, b.surface2, t),
            elevated = lerp(a.elevated, b.elevated, t),
            hairline = lerp(a.hairline, b.hairline, t),
            hairlineStrong = lerp(a.hairlineStrong, b.hairlineStrong, t),
            text = lerp(a.text, b.text, t),
            textDim = lerp(a.textDim, b.textDim, t),
            textFaint = lerp(a.textFaint, b.textFaint, t),
            accent = lerp(a.accent, b.accent, t),
            accentDim = lerp(a.accentDim, b.accentDim, t),
            glow = lerp(a.glow, b.glow, t),
            // The light fades out, moves while invisible and fades back in.
            backdrop = if (t < 0.5f) lerp(a.backdrop, a.backdrop.copy(alpha = 0f), t * 2) else lerp(b.backdrop.copy(alpha = 0f), b.backdrop, t * 2 - 1),
            backdropAt = if (t < 0.5f) a.backdropAt else b.backdropAt,
            backdropRadius = if (t < 0.5f) a.backdropRadius else b.backdropRadius,
            void = lerp(a.void, b.void, t),
            textQuiet = lerp(a.textQuiet, b.textQuiet, t),
        )
    }
}

object Scenes {
    const val VOID = "void"

    private fun rgba(r: Int, g: Int, b: Int, a: Float) = Color(r, g, b, (a * 255).toInt())

    private fun scene(
        bg: Long, surface: Long, surface2: Long, elevated: Long,
        hair: Triple<Int, Int, Int>, hairA: Float, hairStrongA: Float,
        text: Long, textDim: Long, textFaint: Long,
        accent: Long, accentDimA: Float,
        backdrop: Color, at: Offset, radius: Float,
        void: Long, textQuiet: Long,
    ): Palette {
        val a = Color(accent)
        return Palette(
            bg = Color(bg), surface = Color(surface), surface2 = Color(surface2), elevated = Color(elevated),
            hairline = rgba(hair.first, hair.second, hair.third, hairA),
            hairlineStrong = rgba(hair.first, hair.second, hair.third, hairStrongA),
            text = Color(text), textDim = Color(textDim), textFaint = Color(textFaint),
            accent = a, accentDim = a.copy(alpha = accentDimA),
            glow = a,
            backdrop = backdrop, backdropAt = at, backdropRadius = radius,
            void = Color(void), textQuiet = Color(textQuiet),
        )
    }

    /** The original look. Identical to the 1.2 tokens; no glow. */
    val void = Palette(
        bg = Color(0xFF0A0B0D),
        surface = Color(0xFF111317),
        surface2 = Color(0xFF171A1F),
        elevated = Color(0xFF1D2026),
        hairline = Color.White.copy(alpha = 0.07f),
        hairlineStrong = Color.White.copy(alpha = 0.12f),
        text = Color(0xFFECEEF1),
        textDim = Color(0xFFA1A7AF),
        textFaint = Color(0xFF646A73),
        accent = Color(0xFF8FD3FF),
        accentDim = Color(0x248FD3FF),
        glow = Color(0x008FD3FF),
        backdrop = Color(0x008FD3FF),
        backdropAt = Offset(0.5f, 0f),
        backdropRadius = 1f,
        void = Color(0xFF04060A),
        textQuiet = Color(0xFF8A9099),
    )

    val sakura = scene(
        0xFF0B0508, 0xFF120A0E, 0xFF1F1219, 0xFF26161F, Triple(255, 170, 205), 0.09f, 0.17f,
        0xFFFFF3F8, 0xFFE0B8C9, 0xFF8A6273, 0xFFFF8FBB, 0.15f,
        rgba(255, 143, 187, 0.07f), Offset(0.85f, -0.1f), 1.1f,
        0xFF0D0609, 0xFFC49AAD,
    )
    val aurora = scene(
        0xFF040A0A, 0xFF071010, 0xFF0D1918, 0xFF12211F, Triple(160, 255, 220), 0.08f, 0.15f,
        0xFFECFAF5, 0xFFA3C4B9, 0xFF557268, 0xFF7CF2C8, 0.14f,
        rgba(63, 208, 201, 0.10f), Offset(0.5f, -0.25f), 1.3f,
        0xFF030807, 0xFF86A99C,
    )
    val frost = scene(
        0xFF070A10, 0xFF0A0F17, 0xFF111824, 0xFF172030, Triple(190, 220, 255), 0.08f, 0.15f,
        0xFFEEF4FB, 0xFFA8B6C8, 0xFF5B697B, 0xFFA9D8FF, 0.14f,
        rgba(169, 216, 255, 0.06f), Offset(0.5f, -0.6f), 1.6f,
        0xFF05080D, 0xFF8999AD,
    )
    val embers = scene(
        0xFF0B0705, 0xFF110B08, 0xFF1A120D, 0xFF231812, Triple(255, 200, 160), 0.08f, 0.15f,
        0xFFFBF1E8, 0xFFCFB4A1, 0xFF77604E, 0xFFFFA463, 0.14f,
        rgba(255, 120, 48, 0.14f), Offset(0.5f, 1.25f), 1.3f,
        0xFF0A0604, 0xFFAE9480,
    )
    val deepspace = scene(
        0xFF07060D, 0xFF0B0914, 0xFF13101F, 0xFF1A1629, Triple(200, 185, 255), 0.08f, 0.15f,
        0xFFF1EFFB, 0xFFB3ABCC, 0xFF625A7D, 0xFFB49DFF, 0.14f,
        rgba(150, 110, 255, 0.10f), Offset(0.18f, 0.22f), 1.0f,
        0xFF05040A, 0xFF958DAE,
    )

    val ids = listOf(VOID, "sakura", "aurora", "frost", "embers", "deepspace")

    /** Unknown or absent ids fall back to void. */
    fun of(id: String?): Palette = when (id) {
        "sakura" -> sakura
        "aurora" -> aurora
        "frost" -> frost
        "embers" -> embers
        "deepspace" -> deepspace
        else -> void
    }

    /**
     * The scene as the desktop paints it (desktop/src/styles/deep.css): the accent is the sphere's colour, so
     * every button and highlight follows the orb, and each surface is the scene's void with a little of that
     * colour mixed in. Hairlines are the accent at low alpha rather than grey.
     */
    fun compose(sceneId: String?, orbId: String?): Palette {
        val base = of(sceneId)
        val a = OrbPalettes.of(orbId).accent
        fun mix(pct: Float) = lerp(base.void, a.copy(alpha = 1f), pct)
        return base.copy(
            bg = mix(0.03f),
            surface = mix(0.05f),
            surface2 = mix(0.085f),
            elevated = mix(0.11f),
            hairline = a.copy(alpha = 0.085f),
            hairlineStrong = a.copy(alpha = 0.16f),
            accent = a,
            accentDim = a.copy(alpha = 0.14f),
            // Void stays flat (no coloured shadows); the scenes that glow, glow in the sphere's colour.
            glow = if (base.glow.alpha > 0.01f) a.copy(alpha = base.glow.alpha) else a.copy(alpha = 0f),
        )
    }
}

/** One sphere colour (desktop/src/orb/palettes.ts). accent = rim, glow and swirl; deep = the dark glass body. */
data class OrbPalette(val id: String, val name: String, val accent: Color, val deep: Color)

object OrbPalettes {
    private fun deep(r: Float, g: Float, b: Float) = Color(r, g, b)

    val all = listOf(
        OrbPalette("ice", "Ice", Color(0xFF8FD3FF), deep(0.028f, 0.06f, 0.092f)),
        OrbPalette("aurora", "Aurora", Color(0xFF7CF2C8), deep(0.02f, 0.07f, 0.058f)),
        OrbPalette("violet", "Violet", Color(0xFFB49DFF), deep(0.05f, 0.036f, 0.1f)),
        OrbPalette("rose", "Rose", Color(0xFFFF92BD), deep(0.09f, 0.03f, 0.06f)),
        OrbPalette("ember", "Ember", Color(0xFFFFA463), deep(0.09f, 0.045f, 0.02f)),
        OrbPalette("crimson", "Crimson", Color(0xFFFF6B6B), deep(0.09f, 0.022f, 0.026f)),
        OrbPalette("silver", "Silver", Color(0xFFE3E8EF), deep(0.05f, 0.055f, 0.066f)),
    )

    /** Unknown or absent ids fall back to ice, like the desktop. */
    fun of(id: String?): OrbPalette = all.firstOrNull { it.id == id } ?: all[0]
}

/**
 * Shared "Refined minimal" tokens — identical to the desktop (docs/ARCHITECTURE.md). Colours come
 * from the current [Palette] (snapshot state), so a theme change recomposes and animates everything.
 */
object J {
    private var current by mutableStateOf(Scenes.void)

    /** The palette on screen right now (mid-animation during a theme change). */
    val palette: Palette get() = current

    /** Set the palette without animating (cold start) or as one animation frame. */
    fun applyPalette(p: Palette) {
        current = p
    }

    val bg get() = current.bg
    val surface get() = current.surface
    val surface2 get() = current.surface2
    val elevated get() = current.elevated
    val hairline get() = current.hairline
    val hairlineStrong get() = current.hairlineStrong
    val text get() = current.text
    val textDim get() = current.textDim
    val textFaint get() = current.textFaint
    /** Minimum colour for small readable secondary text. */
    val textQuiet get() = current.textQuiet
    /** The scene's void: Home's backdrop. */
    val void get() = current.void
    val accent get() = current.accent
    val accentDim get() = current.accentDim
    /** Accent haze for inputs and your messages; fully transparent in void. */
    val glow get() = current.glow
    val warm = Color(0xFFF4C987)
    val danger = Color(0xFFF28B82)
    val success = Color(0xFF8BD3A8)
    /** Text and icons on an accent fill (desktop --on-accent). */
    val onAccent = Color(0xFF06121B)
    val onWarm = Color(0xFF1D1305)

    /** Controls and floating surfaces (buttons, inputs, menus, dialogs, toasts): one small radius (desktop --r). */
    val r6 = RoundedCornerShape(6.dp)
    /** The edge of a control: outlined buttons, inputs, checkboxes (desktop --line-control). */
    val lineControl = Color.White.copy(alpha = 0.22f)
    val sheet = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp)

    val ease = CubicBezierEasing(0.2f, 0.8f, 0.2f, 1f)
    fun <T> fast(): FiniteAnimationSpec<T> = tween(180, easing = ease)
    fun <T> med(): FiniteAnimationSpec<T> = tween(240, easing = ease)
    fun <T> slow(): FiniteAnimationSpec<T> = tween(320, easing = ease)
}

/** The scene's ambient light, drawn behind the content. Nothing in void. */
fun Modifier.sceneBackdrop(): Modifier = drawBehind {
    val p = J.palette
    if (p.backdrop.alpha <= 0.002f) return@drawBehind
    val center = Offset(size.width * p.backdropAt.x, size.height * p.backdropAt.y)
    drawRect(Brush.radialGradient(listOf(p.backdrop, p.backdrop.copy(alpha = 0f)), center = center, radius = size.width * p.backdropRadius))
}

/** Newsreader (variable: weight and optical size), for the words people read: titles, headings, replies, notes. */
private fun newsreader(weight: Int, opsz: Float, italic: Boolean = false) = Font(
    resId = if (italic) R.font.newsreader_italic else R.font.newsreader,
    weight = FontWeight(weight),
    style = if (italic) FontStyle.Italic else FontStyle.Normal,
    variationSettings = FontVariation.Settings(FontVariation.weight(weight), FontVariation.Setting("opsz", opsz)),
)

/** Reading text (replies, notes, list text that reads as prose): Newsreader at a text optical size. */
val Serif = FontFamily(
    newsreader(400, 16f), newsreader(500, 16f), newsreader(600, 16f),
    newsreader(400, 16f, italic = true), newsreader(600, 16f, italic = true),
)

/** Screen titles and big numbers: Newsreader cut for display sizes. */
val SerifDisplay = FontFamily(newsreader(400, 36f), newsreader(500, 36f), newsreader(600, 36f))

/** Controls, labels and dense lists: the phone's own UI face (Roboto, One UI's font on a Galaxy). */
val Sans: FontFamily = FontFamily.Default

/** Code, paths, ids and figures that must line up. */
val Mono = FontFamily(
    Font(R.font.ibm_plex_mono_regular, FontWeight.Normal),
    Font(R.font.ibm_plex_mono_medium, FontWeight.Medium),
)

/**
 * Text styles (desktop styles/tokens.css: --font-serif, --font-ui, --font-mono). Getters, so their colours
 * follow the current theme. Serif for what's read, sans for what's operated, mono for what must line up.
 */
object JType {
    /** The one big line on a screen that has no title (Home's "Connect your PC"). */
    val display get() = TextStyle(fontFamily = SerifDisplay, fontWeight = FontWeight.Normal, fontSize = 30.sp, lineHeight = 36.sp, letterSpacing = (-0.01).em, color = J.text)
    /** Screen titles (desktop .view-title, 28px serif). */
    val page get() = TextStyle(fontFamily = SerifDisplay, fontWeight = FontWeight.Medium, fontSize = 28.sp, lineHeight = 34.sp, letterSpacing = (-0.015).em, color = J.text)
    /** Sheet and dialog titles, a conversation's name. */
    val title get() = TextStyle(fontFamily = SerifDisplay, fontWeight = FontWeight.Medium, fontSize = 21.sp, lineHeight = 27.sp, letterSpacing = (-0.01).em, color = J.text)
    /** Button labels and other short emphasised UI text. */
    val heading get() = TextStyle(fontFamily = Sans, fontWeight = FontWeight.Medium, fontSize = 15.sp, lineHeight = 20.sp, color = J.text)
    /** Section headings inside a screen ("Connection", "Voice"): serif, sentence case. */
    val section get() = TextStyle(fontFamily = Serif, fontWeight = FontWeight.Medium, fontSize = 18.sp, lineHeight = 24.sp, color = J.text)
    /** Row titles, inputs, list items: the UI face. */
    val body get() = TextStyle(fontFamily = Sans, fontWeight = FontWeight.Normal, fontSize = 16.sp, lineHeight = 22.sp, color = J.text)
    /** Argus's replies and other reading text: serif at a comfortable size and leading. */
    val reply get() = TextStyle(fontFamily = Serif, fontWeight = FontWeight.Normal, fontSize = 18.sp, lineHeight = 28.sp, color = J.text)
    val small get() = TextStyle(fontFamily = Sans, fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 20.sp, color = J.textDim)
    val caption get() = TextStyle(fontFamily = Sans, fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 18.sp, color = J.textQuiet)
    /** Small meta labels (status, counts). Sentence case; no tracked-out capitals. */
    val label get() = TextStyle(fontFamily = Sans, fontWeight = FontWeight.Medium, fontSize = 13.sp, lineHeight = 18.sp, color = J.textQuiet)
    val mono get() = TextStyle(fontFamily = Mono, fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 19.sp, color = J.textDim)
}

/**
 * [scene] is Settings.appearance.scene (null = keep what is showing) and [orb] Settings.appearance.orb, whose
 * colour becomes the accent, as on the desktop. A change cross-fades every
 * token over ~0.6 s; [JarvisTheme] instances in other activities follow the same shared state.
 */
@Composable
fun JarvisTheme(scene: String? = null, orb: String? = null, content: @Composable () -> Unit) {
    if (scene != null) {
        val target = Scenes.compose(scene, orb)
        LaunchedEffect(target) {
            val from = J.palette
            if (from == target) return@LaunchedEffect
            val t = Animatable(0f)
            t.animateTo(1f, tween(640, easing = J.ease)) { J.applyPalette(Palette.lerp(from, target, value)) }
            J.applyPalette(target)
        }
    }
    val scheme = darkColorScheme(
        primary = J.accent,
        onPrimary = J.onAccent,
        primaryContainer = J.accentDim,
        onPrimaryContainer = J.accent,
        secondary = J.warm,
        background = J.bg,
        onBackground = J.text,
        surface = J.surface,
        onSurface = J.text,
        surfaceVariant = J.surface2,
        onSurfaceVariant = J.textDim,
        surfaceContainer = J.surface2,
        surfaceContainerHigh = J.elevated,
        surfaceContainerHighest = J.elevated,
        surfaceContainerLow = J.surface,
        outline = J.hairlineStrong,
        outlineVariant = J.hairline,
        error = J.danger,
        scrim = Color.Black.copy(alpha = 0.6f),
    )
    val base = Typography()
    val typography = Typography(
        displayLarge = base.displayLarge.copy(fontFamily = Sans),
        displayMedium = base.displayMedium.copy(fontFamily = Sans),
        displaySmall = base.displaySmall.copy(fontFamily = Sans),
        headlineLarge = base.headlineLarge.copy(fontFamily = Sans),
        headlineMedium = base.headlineMedium.copy(fontFamily = Sans),
        headlineSmall = base.headlineSmall.copy(fontFamily = Sans),
        titleLarge = base.titleLarge.copy(fontFamily = Sans),
        titleMedium = base.titleMedium.copy(fontFamily = Sans),
        titleSmall = base.titleSmall.copy(fontFamily = Sans),
        bodyLarge = base.bodyLarge.copy(fontFamily = Sans),
        bodyMedium = base.bodyMedium.copy(fontFamily = Sans),
        bodySmall = base.bodySmall.copy(fontFamily = Sans),
        labelLarge = base.labelLarge.copy(fontFamily = Sans),
        labelMedium = base.labelMedium.copy(fontFamily = Sans),
        labelSmall = base.labelSmall.copy(fontFamily = Sans),
    )
    MaterialTheme(colorScheme = scheme, typography = typography, content = content)
}
