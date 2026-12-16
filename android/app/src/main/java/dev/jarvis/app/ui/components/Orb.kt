package dev.jarvis.app.ui.components

import android.graphics.RuntimeShader
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.unit.IntSize
import kotlin.math.roundToInt
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.jarvis.app.assistant.Phase
import dev.jarvis.app.graph
import dev.jarvis.app.ui.theme.OrbPalette
import dev.jarvis.app.ui.theme.OrbPalettes
import kotlin.math.exp
import kotlin.math.min
import kotlin.math.sin
import kotlinx.coroutines.delay

/**
 * The orb: the desktop's sphere (desktop/src/orb), ported shader-for-shader.
 *  idle          dim, slow breath
 *  listening     brightens, the edge ripples with the mic level
 *  thinking      slow internal swirl
 *  speaking      pulses with the output level
 *  disconnected  desaturated and dimmed (offline / not paired)
 * Colour is the user's sphere colour from the PC (Settings → Appearance), cached for cold starts.
 *
 * Battery: it only draws while the screen is started (nothing in the background), runs at the display's
 * rate only while it reacts to a voice, at 30 fps at rest and 15 fps when the window isn't focused (shade
 * pulled down, a dialog on top), exactly like the desktop.
 */
enum class OrbState(val energy: Float, val swirl: Float, val ripple: Float, val dim: Float, val speed: Float) {
    IDLE(0.4f, 0.18f, 0.12f, 0f, 0.5f),
    LISTENING(0.92f, 0.22f, 1f, 0f, 1.15f),
    THINKING(0.62f, 1f, 0.08f, 0f, 0.95f),
    SPEAKING(0.88f, 0.3f, 0.5f, 0f, 1f),
    DISCONNECTED(0.2f, 0.08f, 0f, 1f, 0.25f),
    ;

    val reactive get() = this == LISTENING || this == SPEAKING

    companion object {
        fun of(phase: Phase, dimmed: Boolean): OrbState = when (phase) {
            Phase.IDLE -> if (dimmed) DISCONNECTED else IDLE
            Phase.LISTENING -> LISTENING
            Phase.THINKING -> THINKING
            Phase.SPEAKING -> SPEAKING
        }
    }
}

/** Everything one animation frame of the orb and its dial needs. Mutated by [rememberOrbDriver]'s loop. */
class OrbDriver internal constructor(palette: OrbPalette) {
    /** Bumped once per frame; reading it from a draw block re-runs only that draw block. */
    var frame by mutableIntStateOf(0)
        internal set

    var time = (Math.random() * 100).toFloat()
    var energy = OrbState.IDLE.energy
    var swirl = OrbState.IDLE.swirl
    var ripple = OrbState.IDLE.ripple
    var dim = OrbState.IDLE.dim
    var speed = OrbState.IDLE.speed
    var level = 0f
    var warm = 0f
    val accent = floatArrayOf(palette.accent.red, palette.accent.green, palette.accent.blue)
    val deep = floatArrayOf(palette.deep.red, palette.deep.green, palette.deep.blue)

    // Dial: the two arc rings' angles (degrees), how lit the ticks are, and the state-driven emphasis.
    var sweep = 0f
    var counter = 0f
    var tickLevel = 0f
    var sweepSpeed = 360f / 48f
    var counterSpeed = 360f / 90f
    var arcA = 0.55f
    var tickBase = 0.2f
    var dialAlpha = 1f
    var reducedMotion = false
    var state = OrbState.IDLE
        internal set

    val accentColor get() = Color(accent[0], accent[1], accent[2])
    val deepColor get() = Color(deep[0], deep[1], deep[2])
}

/** Settings → Accessibility → Remove animations (the system-wide animator scale set to 0). */
@Composable
fun rememberReducedMotion(): Boolean {
    val ctx = LocalContext.current
    var reduced by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        reduced = Settings.Global.getFloat(ctx.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        onPauseOrDispose { }
    }
    return reduced
}

@Composable
fun rememberOrbPalette(): OrbPalette {
    val g = LocalContext.current.graph
    val settings by g.store.settings.collectAsState()
    val prefs by g.prefs.prefs.collectAsState()
    return OrbPalettes.of(settings?.appearance?.orb ?: prefs.orb)
}

/**
 * One frame loop for an orb and its dial. Mirrors desktop/src/orb/Orb.tsx: state parameters glide toward
 * their targets, colour changes glide rather than snap, the level has a fast attack and a slower release.
 */
@Composable
fun rememberOrbDriver(phase: Phase, level: Float, dimmed: Boolean = false, warm: Boolean = false, paletteOverride: OrbPalette? = null): OrbDriver {
    val palette = paletteOverride ?: rememberOrbPalette()
    val driver = remember { OrbDriver(palette) }
    val state = OrbState.of(phase, dimmed)
    val inputs: State<Inputs> = rememberUpdatedState(Inputs(state, level, warm, palette))
    val reduced = rememberReducedMotion()
    val reducedState = rememberUpdatedState(reduced)
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val window = LocalWindowInfo.current

    LaunchedEffect(driver, lifecycle) {
        // Started only: no frames at all while the app is in the background or the screen is off.
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var last = withFrameNanos { it }
            var lastLevelAt = 0L
            while (true) {
                val now = withFrameNanos { it }
                val dt = ((now - last) / 1e9f).coerceIn(0f, 0.1f)
                last = now
                val inp = inputs.value
                val reducedMotion = reducedState.value
                driver.step(inp, dt, now, reducedMotion, lastLevelAt).also { if (it) lastLevelAt = now }
                driver.frame++
                // Full rate only while it reacts to a voice; a resting orb drifts slowly and looks the same at
                // 30 fps, and at 15 fps when the window isn't focused.
                if (!inp.state.reactive) {
                    val gapMs = if (window.isWindowFocused) 1000L / 30 else 1000L / 15
                    delay(gapMs - 6)
                }
            }
        }
    }
    return driver
}

internal data class Inputs(val state: OrbState, val level: Float, val warm: Boolean, val palette: OrbPalette)

/** Advances one frame. Returns true when the level source was live this frame. */
internal fun OrbDriver.step(inp: Inputs, dt: Float, nowNanos: Long, reduced: Boolean, lastLevelAt: Long): Boolean {
    val target = inp.state
    this.state = target
    this.reducedMotion = reduced
    val k = 1f - exp(-dt * 4.5f)
    energy += (target.energy - energy) * k
    swirl += (target.swirl - swirl) * k
    ripple += (target.ripple - ripple) * k
    dim += (target.dim - dim) * k
    speed += (target.speed - speed) * k
    warm += ((if (inp.warm) 1f else 0f) - warm) * k
    val pa = inp.palette.accent
    val pd = inp.palette.deep
    accent[0] += (pa.red - accent[0]) * k; accent[1] += (pa.green - accent[1]) * k; accent[2] += (pa.blue - accent[2]) * k
    deep[0] += (pd.red - deep[0]) * k; deep[1] += (pd.green - deep[1]) * k; deep[2] += (pd.blue - deep[2]) * k

    // Level: the mic while listening, the playback while speaking. A reply whose audio carries no level
    // (or between chunks) still pulses gently, as on the desktop.
    val raw = inp.level.coerceIn(0f, 1f)
    val live = raw > 0.01f
    val fresh = live || (nowNanos - lastLevelAt) < 600_000_000L
    val lvl = when (target) {
        OrbState.LISTENING -> raw
        OrbState.SPEAKING -> if (fresh) raw else 0.35f + 0.25f * sin(nowNanos / 1e6f / 160f)
        else -> 0f
    }.coerceIn(0f, 1f)
    val attack = if (lvl > level) 1f - exp(-dt * 28f) else 1f - exp(-dt * 7f)
    level += (lvl - level) * attack

    time += dt * speed * (if (reduced) 0.3f else 1f)

    // Dial (desktop home.css): ticks follow the voice level, the arcs sweep faster while thinking.
    val thinking = target == OrbState.THINKING
    val tSweep = if (thinking) 360f / 5f else 360f / 48f
    val tCounter = if (thinking) 360f / 12f else 360f / 90f
    sweepSpeed += (tSweep - sweepSpeed) * k
    counterSpeed += (tCounter - counterSpeed) * k
    val paused = target == OrbState.DISCONNECTED
    if (!reduced && !paused) {
        sweep = (sweep + sweepSpeed * dt) % 360f
        counter = (counter - counterSpeed * dt) % 360f
    }
    val tickTarget = if (target.reactive && !reduced) min(1f, level * 1.6f) else 0f
    tickLevel += (tickTarget - tickLevel) * (1f - exp(-dt * 11f))
    val tArc = when (target) {
        OrbState.THINKING -> 0.85f
        OrbState.SPEAKING -> 0.55f + tickLevel * 0.45f
        else -> 0.55f
    }
    arcA += (tArc - arcA) * k
    tickBase += ((if (target == OrbState.LISTENING) 0.4f else 0.2f) - tickBase) * k
    dialAlpha += ((if (paused) 0.35f else 1f) - dialAlpha) * k
    return live
}

/** The sphere alone (top bars, the assistant overlay). */
@Composable
fun Orb(phase: Phase, level: Float, modifier: Modifier = Modifier, dimmed: Boolean = false, warm: Boolean = false) {
    val driver = rememberOrbDriver(phase, level, dimmed, warm)
    OrbCanvas(driver, modifier)
}

/** Draws [driver]'s sphere into the bounds of [modifier]. The sphere fills ~54% of it; the rest is glow. */
@Composable
fun OrbCanvas(driver: OrbDriver, modifier: Modifier) {
    if (Build.VERSION.SDK_INT >= 33) ShaderOrb(driver, modifier) else CanvasOrb(driver, modifier)
}

@RequiresApi(33)
@Composable
private fun ShaderOrb(driver: OrbDriver, modifier: Modifier) {
    val shader = remember { RuntimeShader(ORB_AGSL) }
    val layer = rememberGraphicsLayer()
    Box(
        modifier.drawWithCache {
            val brush = ShaderBrush(shader)
            // Like the desktop (Orb.tsx caps devicePixelRatio at 1.5 for a big orb, 2 for a small one): the sphere
            // is soft glass, so it is shaded at 1.5 px per dp into an offscreen layer and scaled up. At 3x density
            // that is a quarter of the pixels; the dial around it stays vector-sharp.
            val pxPerDp = if (size.minDimension / density >= 200f) 1.5f else 2f
            val k = (pxPerDp / density).coerceIn(0.25f, 1f)
            val w = (size.width * k).roundToInt().coerceAtLeast(1)
            val h = (size.height * k).roundToInt().coerceAtLeast(1)
            val sx = size.width / w
            val sy = size.height / h
            layer.compositingStrategy = androidx.compose.ui.graphics.layer.CompositingStrategy.Offscreen
            onDrawBehind {
                driver.frame // subscribe: redraw (only) this layer each frame
                val d = driver
                val ripple = d.ripple * (if (d.reducedMotion) 0.25f else 1f)
                shader.setFloatUniform("u_res", w.toFloat(), h.toFloat())
                shader.setFloatUniform("u_time", d.time)
                shader.setFloatUniform("u_energy", d.energy)
                shader.setFloatUniform("u_swirl", d.swirl)
                shader.setFloatUniform("u_ripple", ripple)
                shader.setFloatUniform("u_level", d.level)
                shader.setFloatUniform("u_warm", d.warm)
                shader.setFloatUniform("u_dim", d.dim)
                shader.setFloatUniform("u_accent", d.accent[0], d.accent[1], d.accent[2])
                shader.setFloatUniform("u_deep", d.deep[0], d.deep[1], d.deep[2])
                layer.record(IntSize(w, h)) { drawRect(brush) }
                scale(sx, sy, pivot = Offset.Zero) { drawLayer(layer) }
            }
        },
    )
}

private val WARM = Color(0xFFF4C987)

/** API 31–32 (no AGSL): the desktop's 2D fallback, a little richer. Same states, same colours. */
@Composable
private fun CanvasOrb(driver: OrbDriver, modifier: Modifier) {
    Box(
        modifier.drawBehind {
            driver.frame
            drawCanvasOrb(driver)
        },
    )
}

private fun DrawScope.drawCanvasOrb(d: OrbDriver) {
    val half = min(size.width, size.height) / 2f
    val c = center
    val e = d.energy
    val r = half * 0.54f * (1f + 0.018f * sin(d.time * 1.25f) + d.level * 0.11f * d.ripple)
    val tint = androidx.compose.ui.graphics.lerp(d.accentColor, WARM, d.warm)
    val dimK = 1f - d.dim * 0.55f
    // Glow
    drawCircle(
        Brush.radialGradient(
            0f to tint.copy(alpha = (0.12f + 0.4f * e + 0.32f * d.level) * dimK),
            1f to Color.Transparent,
            center = c, radius = half * 0.98f,
        ),
        radius = half, center = c,
    )
    // Dark glass body with tint pooled at the centre
    drawCircle(
        Brush.radialGradient(
            0f to androidx.compose.ui.graphics.lerp(d.deepColor, tint, 0.10f + 0.12f * e),
            0.8f to d.deepColor,
            1f to androidx.compose.ui.graphics.lerp(d.deepColor, tint, 0.5f * dimK),
            center = c, radius = r,
        ),
        radius = r, center = c,
    )
    // Swirl while thinking
    if (d.swirl > 0.25f) {
        val a = d.time * 40f
        drawArc(
            Brush.sweepGradient(listOf(Color.Transparent, tint.copy(alpha = 0.35f * d.swirl * dimK), Color.Transparent), c),
            a, 200f, false,
            topLeft = c - Offset(r * 0.62f, r * 0.62f),
            size = androidx.compose.ui.geometry.Size(r * 1.24f, r * 1.24f),
            style = Stroke(width = r * 0.16f),
        )
    }
    // Luminous rim
    drawCircle(tint.copy(alpha = (0.35f + 0.55f * e) * dimK), radius = r, center = c, style = Stroke(width = half * 0.012f))
    // Listening ripples
    if (d.ripple * d.level > 0.02f) {
        for (i in 0..1) {
            val p = (d.time * 0.9f + i * 0.5f) % 1f
            drawCircle(
                tint.copy(alpha = (1f - p) * 0.4f * d.ripple * d.level),
                radius = r * (1f + p * 0.35f), center = c, style = Stroke(width = half * 0.008f),
            )
        }
    }
    // Key light, upper left
    val hl = c + Offset(-r * 0.34f, -r * 0.40f)
    drawCircle(
        Brush.radialGradient(0f to Color.White.copy(alpha = (0.07f + 0.12f * e) * dimK), 1f to Color.Transparent, center = hl, radius = r * 0.62f),
        radius = r * 0.62f, center = hl,
    )
}

/** Shared with the tests: the shader must declare every uniform the renderer sets. */
internal val ORB_UNIFORMS = listOf("u_res", "u_time", "u_energy", "u_swirl", "u_ripple", "u_level", "u_warm", "u_dim", "u_accent", "u_deep")

/**
 * desktop/src/orb/shader.ts FRAG, in AGSL. Differences are mechanical (plus one branch that skips the body outside
 * the sphere, where it is multiplied by zero anyway): AGSL hands main() the pixel
 * position with y pointing down, so it is flipped to GL's bottom-up space first (the key light stays upper
 * left), and the result is returned instead of written to gl_FragColor. Output is premultiplied, as there.
 */
internal const val ORB_AGSL = """
uniform float2 u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_swirl;
uniform float u_ripple;
uniform float u_level;
uniform float u_warm;
uniform float u_dim;
uniform float3 u_accent;
uniform float3 u_deep;

// Simplex 3D noise - Ian McEwan, Ashima Arts (MIT).
float3 mod289(float3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
float4 mod289(float4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
float4 permute(float4 x) { return mod289(((x * 34.0) + 1.0) * x); }
float4 taylorInvSqrt(float4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(float3 v) {
  float2 C = float2(1.0 / 6.0, 1.0 / 3.0);
  float4 D = float4(0.0, 0.5, 1.0, 2.0);
  float3 i = floor(v + dot(v, C.yyy));
  float3 x0 = v - i + dot(i, C.xxx);
  float3 g = step(x0.yzx, x0.xyz);
  float3 l = 1.0 - g;
  float3 i1 = min(g.xyz, l.zxy);
  float3 i2 = max(g.xyz, l.zxy);
  float3 x1 = x0 - i1 + C.xxx;
  float3 x2 = x0 - i2 + C.yyy;
  float3 x3 = x0 - D.yyy;
  i = mod289(i);
  float4 p = permute(permute(permute(i.z + float4(0.0, i1.z, i2.z, 1.0)) + i.y + float4(0.0, i1.y, i2.y, 1.0)) + i.x + float4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  float3 ns = n_ * D.wyz - D.xzx;
  float4 j = p - 49.0 * floor(p * ns.z * ns.z);
  float4 x_ = floor(j * ns.z);
  float4 y_ = floor(j - 7.0 * x_);
  float4 x = x_ * ns.x + ns.yyyy;
  float4 y = y_ * ns.x + ns.yyyy;
  float4 h = 1.0 - abs(x) - abs(y);
  float4 b0 = float4(x.xy, y.xy);
  float4 b1 = float4(x.zw, y.zw);
  float4 s0 = floor(b0) * 2.0 + 1.0;
  float4 s1 = floor(b1) * 2.0 + 1.0;
  float4 sh = -step(h, float4(0.0));
  float4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  float4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  float3 p0 = float3(a0.xy, h.x);
  float3 p1 = float3(a0.zw, h.y);
  float3 p2 = float3(a1.xy, h.z);
  float3 p3 = float3(a1.zw, h.w);
  float4 norm = taylorInvSqrt(float4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  float4 m = max(0.6 - float4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, float4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

float hash(float2 p) { return fract(sin(dot(p, float2(12.9898, 78.233))) * 43758.5453); }

half4 main(float2 fc) {
  float2 frag = float2(fc.x, u_res.y - fc.y);
  float2 p = (frag - 0.5 * u_res) / (0.5 * min(u_res.x, u_res.y));
  float r = length(p);
  float a = atan(p.y, p.x);
  float t = u_time;
  float lvl = u_level;

  // Living boundary: slow breath + low-frequency wobble, ripples scale with level.
  float breath = 0.018 * sin(t * 1.25) + 0.008 * sin(t * 0.53 + 1.7);
  float2 ca = float2(cos(a), sin(a));
  float n1 = snoise(float3(ca * 1.2, t * 0.45));
  float n2 = snoise(float3(ca * 2.8 + 3.0, t * 1.6));
  float baseR = 0.54;
  float R = baseR * (1.0 + breath + lvl * 0.11 * u_ripple + n1 * 0.012 + n2 * 0.03 * lvl * u_ripple);
  float d = r - R;
  float px = 2.0 / min(u_res.x, u_res.y);
  float inside = 1.0 - smoothstep(-px * 1.2, px * 1.2, d);

  float3 accent = u_accent;
  float3 warmC = float3(0.957, 0.788, 0.529);
  float3 tint = mix(accent, warmC, u_warm);
  float e = u_energy;

  // Body: dark glass with a luminous rim and an internal swirl.
  float2 q = p / R;
  float qr = clamp(length(q), 0.0, 1.0);
  float z = sqrt(max(0.0, 1.0 - qr * qr));
  float3 body = u_deep;
  // Phone-only: the body is multiplied by inside (0 out here), so its three noise calls are skipped for the
  // ~3/4 of the square that is glow. Same image, about half the GPU time.
  if (d < px * 1.2) {
  float ang = t * (0.12 + 0.35 * u_swirl);
  float2x2 rot = float2x2(cos(ang), -sin(ang), sin(ang), cos(ang));
  float2 qs = rot * q;
  float warp = snoise(float3(qs * 1.1, t * 0.18));
  float s1 = snoise(float3(qs * 1.7 + float2(warp * 0.9, -warp * 0.6), t * 0.22));
  float s2 = snoise(float3(rot * qs * 2.3 + 7.0, t * 0.4));
  float swirlV = clamp((s1 * 0.65 + s2 * 0.35) * 0.5 + 0.5, 0.0, 1.0);
  float bands = smoothstep(0.42, 0.95, swirlV);

  body += tint * (0.05 + 0.10 * e) * z;
  body += tint * bands * (0.06 + 0.42 * u_swirl) * (0.35 + 0.65 * e) * (0.4 + 0.6 * z);
  float rim = pow(1.0 - z, 2.6);
  body += tint * rim * (0.35 + 1.05 * e + 0.5 * lvl);
  // soft key light, upper left
  float spec = smoothstep(0.62, 0.0, length(q - float2(-0.34, 0.40)));
  body += mix(float3(1.0), accent, 0.3) * spec * spec * (0.07 + 0.12 * e);
  // inner bloom with level
  body += tint * (1.0 - qr) * lvl * (0.22 + 0.25 * u_ripple);
  }

  // Outside: crisp luminous edge + wide soft glow + listening ripples.
  float dOut = max(d, 0.0);
  float edge = exp(-abs(d) / (px * 1.6 + 0.004)) * (0.35 + 0.65 * e);
  float glow = exp(-dOut * (8.5 - 3.5 * e)) * (0.12 + 0.40 * e + 0.32 * lvl);
  float wave = pow(0.5 + 0.5 * sin(dOut * 58.0 - t * 7.0), 8.0) * exp(-dOut * 7.0) * lvl * u_ripple * 0.55;
  float aOut = clamp(glow + wave, 0.0, 1.0) * (1.0 - inside);

  float3 col = body * inside + tint * aOut + tint * edge * 0.55;
  float alpha = clamp(inside + aOut + edge * 0.55, 0.0, 1.0);

  // Offline / off: desaturate and dim.
  float lum = dot(col, float3(0.299, 0.587, 0.114));
  col = mix(col, float3(lum) * float3(0.92, 0.96, 1.0), u_dim * 0.75) * (1.0 - u_dim * 0.4);
  alpha *= (1.0 - u_dim * 0.25);

  // Fade the glow to zero before the canvas edge, dither to kill banding.
  float fade = 1.0 - smoothstep(0.72, 1.0, r);
  col *= fade; alpha *= fade;
  col += (hash(frag + t) - 0.5) / 255.0 * alpha;

  return half4(half3(min(col, float3(alpha))), half(alpha));
}
"""
