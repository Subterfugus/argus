package dev.jarvis.app.voice

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import java.util.Locale
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * On-device speech-to-text with live partials and a normalized mic level.
 *
 * Recognizer choice matters: once Argus is the default assistant, the *default*
 * recognizer may become our own RecognitionService (a proxy), so we always bind an
 * explicit engine — the on-device system recognizer first, then Google's offline-capable
 * service, then whatever else is installed — never ourselves. Must be used on the main thread.
 */
class SpeechInput(private val ctx: Context) {

    sealed interface Event {
        data object Ready : Event
        data class Partial(val text: String) : Event
        data class Final(val text: String) : Event
        data class Error(val code: Int, val message: String) : Event
    }

    private val _level = MutableStateFlow(0f)
    val level: StateFlow<Float> = _level.asStateFlow()

    var onEvent: ((Event) -> Unit)? = null

    /** Listen through a connected Bluetooth headset's mic (the phone setting). */
    var wantsHeadset: () -> Boolean = { false }
    private val headset = HeadsetMic(ctx)
    /** Bumped by every start/cancel, so a headset link that comes up late doesn't start a cancelled session. */
    private var session = 0

    private var recognizer: SpeechRecognizer? = null
    private var onDeviceBroken = false
    private var usingOnDevice = false
    private var gotSpeech = false
    private var lastPartial = ""
    private var retried = false

    val available: Boolean get() = SpeechRecognizer.isRecognitionAvailable(ctx) || SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)

    /**
     * [ambient]: an always-on listen (Assistant), restarted after every utterance: the phone's own mic only (bringing
     * a headset's hands-free link up and down for every restart would cut the user's audio each time).
     */
    fun start(ambient: Boolean = false) {
        cancel()
        retried = false
        val mine = ++session
        headset.begin(!ambient && wantsHeadset()) { if (mine == session) startInternal() }
    }

    /** The session is over: let a headset Argus took go again. */
    private fun finished() {
        headset.release()
    }

    private fun startInternal() {
        lastPartial = ""
        gotSpeech = false
        val useOnDevice = !onDeviceBroken && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx)
        usingOnDevice = useOnDevice
        val r = if (useOnDevice) {
            SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)
        } else {
            val component = pickService()
            if (component != null) SpeechRecognizer.createSpeechRecognizer(ctx, component) else SpeechRecognizer.createSpeechRecognizer(ctx)
        }
        recognizer = r
        r.setRecognitionListener(listener)
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.packageName)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // How long a pause ends the listen. 1.2 s / 1 s cut about one request in fifteen ("Set my alarm for…").
            // Many recognizers ignore these; Assistant also listens again when the words end mid-thought (MidThought).
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, COMPLETE_SILENCE_MS)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, POSSIBLY_COMPLETE_SILENCE_MS)
        runCatching { r.startListening(intent) }.onFailure {
            Log.w(TAG, "startListening failed", it)
            finished()
            onEvent?.invoke(Event.Error(SpeechRecognizer.ERROR_CLIENT, "Speech recognition isn't available."))
        }
    }

    /** Stop capturing and deliver the final result. */
    fun stop() {
        val r = recognizer
        if (r == null) {
            // Still waiting for a headset's link: nothing was heard.
            cancel()
            onEvent?.invoke(Event.Error(SpeechRecognizer.ERROR_SPEECH_TIMEOUT, describe(SpeechRecognizer.ERROR_SPEECH_TIMEOUT)))
            return
        }
        r.runCatching { stopListening() }
    }

    fun cancel() {
        session++
        recognizer?.runCatching {
            cancel()
            destroy()
        }
        recognizer = null
        _level.value = 0f
        finished()
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {
            onEvent?.invoke(Event.Ready)
        }

        override fun onBeginningOfSpeech() {
            gotSpeech = true
        }

        override fun onRmsChanged(rmsdB: Float) {
            // Typical range ≈ -2 dB (silence) … 10 dB (loud speech).
            val norm = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
            _level.value = _level.value * 0.4f + norm * 0.6f
        }

        override fun onBufferReceived(buffer: ByteArray?) = Unit

        override fun onEndOfSpeech() {
            _level.value = 0f
        }

        override fun onError(error: Int) {
            _level.value = 0f
            val fallbackWorthy = usingOnDevice && error in ON_DEVICE_FALLBACK_ERRORS
            if (fallbackWorthy && !retried) {
                Log.i(TAG, "On-device recognizer failed ($error); falling back to service recognizer")
                onDeviceBroken = true
                retried = true
                recognizer?.runCatching { destroy() }
                recognizer = null
                startInternal()
                return
            }
            finished()
            if (error == SpeechRecognizer.ERROR_NO_MATCH && lastPartial.isNotBlank()) {
                onEvent?.invoke(Event.Final(lastPartial))
                return
            }
            onEvent?.invoke(Event.Error(error, describe(error)))
        }

        override fun onResults(results: Bundle?) {
            _level.value = 0f
            finished()
            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            onEvent?.invoke(if (text.isNotEmpty()) Event.Final(text) else if (lastPartial.isNotBlank()) Event.Final(lastPartial) else Event.Error(SpeechRecognizer.ERROR_NO_MATCH, describe(SpeechRecognizer.ERROR_NO_MATCH)))
        }

        override fun onPartialResults(partialResults: Bundle?) {
            val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
            if (text.isNotEmpty()) {
                lastPartial = text
                onEvent?.invoke(Event.Partial(text))
            }
        }

        override fun onEvent(eventType: Int, params: Bundle?) = Unit
    }

    private fun pickService(): ComponentName? {
        val services = ctx.packageManager.queryIntentServices(
            Intent(RecognitionService.SERVICE_INTERFACE),
            PackageManager.ResolveInfoFlags.of(0),
        ).map { ComponentName(it.serviceInfo.packageName, it.serviceInfo.name) }
            .filter { it.packageName != ctx.packageName }
        val preferred = listOf("com.google.android.tts", "com.google.android.as", "com.google.android.googlequicksearchbox")
        preferred.forEach { pkg -> services.firstOrNull { it.packageName == pkg }?.let { return it } }
        val default = Settings.Secure.getString(ctx.contentResolver, "voice_recognition_service")
            ?.let(ComponentName::unflattenFromString)
        if (default != null && default.packageName != ctx.packageName && default in services) return default
        return services.firstOrNull()
    }

    companion object {
        private const val TAG = "SpeechInput"
        const val COMPLETE_SILENCE_MS = 2_000L
        const val POSSIBLY_COMPLETE_SILENCE_MS = 1_500L
        private val ON_DEVICE_FALLBACK_ERRORS = setOf(
            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
            SpeechRecognizer.ERROR_SERVER_DISCONNECTED,
            SpeechRecognizer.ERROR_CANNOT_CHECK_SUPPORT,
            SpeechRecognizer.ERROR_SERVER,
            SpeechRecognizer.ERROR_CLIENT,
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
        )

        fun describe(code: Int): String = when (code) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "I didn't catch that."
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Argus needs microphone access."
            SpeechRecognizer.ERROR_AUDIO -> "The microphone isn't available right now."
            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech recognition needs a connection for this language."
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "The recognizer is busy — try again."
            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "Offline speech for this language isn't installed."
            else -> "Speech recognition failed."
        }
    }
}
