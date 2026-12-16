package dev.jarvis.app.voice

import android.content.Context
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.sin

/**
 * Android TextToSpeech fallback (offline, or when the user prefers the on-device voice).
 * Picks an installed English voice close to the desktop's voice (accent from its first letter,
 * a = American, b = British; gender from its second, m / f), and exposes a synthetic speech-like level
 * for the orb.
 */
class LocalTts(ctx: Context) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val _speaking = MutableStateFlow(false)
    val speaking: StateFlow<Boolean> = _speaking.asStateFlow()
    private val _level = MutableStateFlow(0f)
    val level: StateFlow<Float> = _level.asStateFlow()

    private var ready = false
    private var pending: Pair<String, (() -> Unit)?>? = null
    private var onDone: (() -> Unit)? = null
    private var pulse: Job? = null
    var voiceName: String? = null
        private set

    private val tts: TextToSpeech = createTts(ctx)

    /** The desktop voice id ("am_michael", "bf_emma"…); the phone's own voice follows its accent and gender. */
    private var desktopVoice: String = "am_michael"

    fun follow(desktopVoiceId: String) {
        val id = desktopVoiceId.ifBlank { "am_michael" }
        if (id == desktopVoice) return
        desktopVoice = id
        if (ready) chooseVoice(tts)
    }

    private fun createTts(ctx: Context): TextToSpeech {
        val google = runCatching { ctx.packageManager.getPackageInfo("com.google.android.tts", 0) }.isSuccess
        lateinit var engine: TextToSpeech
        val init = TextToSpeech.OnInitListener { status ->
            if (status == TextToSpeech.SUCCESS) {
                ready = true
                chooseVoice(engine)
                engine.setOnUtteranceProgressListener(progress)
                pending?.let { (t, cb) -> speak(t, cb) }
                pending = null
            }
        }
        engine = if (google) TextToSpeech(ctx, init, "com.google.android.tts") else TextToSpeech(ctx, init)
        return engine
    }

    private fun chooseVoice(engine: TextToSpeech) {
        val voices: Set<Voice> = runCatching { engine.voices }.getOrNull().orEmpty()
        val british = desktopVoice.startsWith("b")
        val male = desktopVoice.getOrNull(1) != 'f'
        val country = if (british) "GB" else "US"
        val local = voices.filter {
            it.locale.language == "en" && it.locale.country == country &&
                !it.isNetworkConnectionRequired &&
                !it.features.orEmpty().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)
        }
        // Google TTS voice names that are male: en-gb-x-rjs/gbd, en-us-x-iol/iom/tpd.
        val maleHints = listOf("rjs", "gbd", "iol", "iom", "tpd", "#male", "-male")
        val femaleHints = listOf("gba", "gbc", "gbg", "sfg", "tpc", "tpf", "#female", "-female")
        val hints = if (male) maleHints else femaleHints
        val best = local.sortedWith(
            compareByDescending<Voice> { v -> hints.any { v.name.lowercase().contains(it) } }
                .thenByDescending { it.quality }
                .thenBy { it.latency },
        ).firstOrNull()
        if (best != null) {
            engine.voice = best
            voiceName = best.name
        } else {
            engine.language = if (british) Locale.UK else Locale.US
            voiceName = engine.voice?.name
        }
        engine.setSpeechRate(1.02f)
        engine.setPitch(0.96f)
    }

    fun speak(text: String, done: (() -> Unit)? = null) {
        val clean = SpeechText.plain(text)
        if (clean.isBlank()) {
            done?.invoke()
            return
        }
        if (!ready) {
            pending = clean to done
            return
        }
        onDone = done
        val id = UUID.randomUUID().toString()
        val params = Bundle().apply { putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id) }
        tts.speak(clean, TextToSpeech.QUEUE_FLUSH, params, id)
        _speaking.value = true
        startPulse()
    }

    fun stop() {
        pending = null
        onDone = null
        runCatching { tts.stop() }
        endSpeaking()
    }

    private val progress = object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) = Unit

        override fun onDone(utteranceId: String?) {
            scope.launch {
                endSpeaking()
                onDone?.invoke()
                onDone = null
            }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
            onDone(utteranceId)
        }
    }

    private fun endSpeaking() {
        pulse?.cancel()
        _level.value = 0f
        _speaking.value = false
    }

    /** Plausible syllable-rate envelope so the orb pulses while the system voice talks. */
    private fun startPulse() {
        pulse?.cancel()
        pulse = scope.launch {
            val start = System.nanoTime()
            while (isActive) {
                val t = (System.nanoTime() - start) / 1e9
                val v = 0.35 + 0.35 * abs(sin(t * 7.3)) * (0.6 + 0.4 * sin(t * 1.7)) + 0.12 * sin(t * 13.1)
                _level.value = v.toFloat().coerceIn(0f, 1f)
                delay(33)
            }
        }
    }
}

/** Turns light markdown into something pleasant to hear. */
object SpeechText {
    fun plain(s: String): String = s
        .replace(Regex("```[\\s\\S]*?```"), " ")
        .replace(Regex("`([^`]*)`"), "$1")
        .replace(Regex("!?\\[([^\\]]*)]\\([^)]*\\)"), "$1")
        .replace(Regex("(?m)^\\s{0,3}#{1,6}\\s*"), "")
        .replace(Regex("(?m)^\\s*[-*•]\\s+"), "")
        .replace(Regex("(?m)^\\s*\\d+[.)]\\s+"), "")
        .replace(Regex("[*_~]{1,3}([^*_~]+)[*_~]{1,3}"), "$1")
        .replace(Regex("https?://\\S+"), "the link")
        .replace(Regex("\\s+"), " ")
        .trim()
}
