package dev.jarvis.app.assist

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.RemoteException
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.SpeechRecognizer
import android.util.Log
import dev.jarvis.app.AssistActivity

/**
 * Makes Argus selectable as the system "Digital assistant app". Long-pressing the side key
 * (when set to the digital assistant) or the corner swipe gesture calls [JarvisSession.onShow],
 * which opens the compact [AssistActivity] overlay that immediately listens.
 */
class JarvisInteractionService : VoiceInteractionService() {
    /** The lock screen's assistant shortcut: the sheet shows over the keyguard (see LockedAsk for what it may send). */
    override fun onLaunchVoiceAssistFromKeyguard() {
        runCatching {
            startActivity(
                Intent(this, AssistActivity::class.java)
                    .setAction(AssistActivity.ACTION_LISTEN)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            )
        }.onFailure { Log.w("JarvisInteraction", "couldn't open over the lock screen", it) }
    }
}

class JarvisSessionService : VoiceInteractionSessionService() {
    override fun onNewSession(args: Bundle?): VoiceInteractionSession = JarvisSession(this)
}

class JarvisSession(context: Context) : VoiceInteractionSession(context) {
    override fun onShow(args: Bundle?, showFlags: Int) {
        super.onShow(args, showFlags)
        val intent = Intent(context, AssistActivity::class.java)
            .setAction(AssistActivity.ACTION_LISTEN)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        try {
            startAssistantActivity(intent)
        } catch (e: Exception) {
            Log.w("JarvisSession", "startAssistantActivity failed; falling back", e)
            runCatching { context.startActivity(intent) }
        }
        // The session window itself has no UI; the overlay activity owns the interaction.
        hide()
    }
}

/**
 * The system requires an assistant to declare a RecognitionService, and may make it the
 * default recognizer. Rather than a dead stub, proxy to a real on-device engine so speech
 * input keeps working for every app (and for Argus itself) after Argus becomes the assistant.
 */
class JarvisRecognitionService : RecognitionService() {
    private var delegate: SpeechRecognizer? = null

    override fun onStartListening(recognizerIntent: Intent, listener: Callback) {
        delegate?.destroy()
        val component = pickDelegate(this)
        val r = when {
            component != null -> SpeechRecognizer.createSpeechRecognizer(this, component)
            SpeechRecognizer.isOnDeviceRecognitionAvailable(this) -> SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
            else -> null
        }
        if (r == null) {
            listener.safe { error(SpeechRecognizer.ERROR_CLIENT) }
            return
        }
        delegate = r
        r.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = listener.safe { readyForSpeech(params ?: Bundle()) }
            override fun onBeginningOfSpeech() = listener.safe { beginningOfSpeech() }
            override fun onRmsChanged(rmsdB: Float) = listener.safe { rmsChanged(rmsdB) }
            override fun onBufferReceived(buffer: ByteArray?) = listener.safe { buffer?.let { bufferReceived(it) } ?: Unit }
            override fun onEndOfSpeech() = listener.safe { endOfSpeech() }
            override fun onError(error: Int) = listener.safe { error(error) }
            override fun onResults(results: Bundle?) = listener.safe { results(results ?: Bundle()) }
            override fun onPartialResults(partialResults: Bundle?) = listener.safe { partialResults(partialResults ?: Bundle()) }
            override fun onEvent(eventType: Int, params: Bundle?) = Unit
        })
        r.startListening(recognizerIntent)
    }

    override fun onStopListening(listener: Callback) {
        delegate?.stopListening()
    }

    override fun onCancel(listener: Callback) {
        delegate?.cancel()
    }

    override fun onDestroy() {
        delegate?.destroy()
        delegate = null
        super.onDestroy()
    }

    private inline fun Callback.safe(block: Callback.() -> Unit) {
        try {
            block()
        } catch (_: RemoteException) {
        }
    }

    companion object {
        fun pickDelegate(ctx: Context): ComponentName? {
            val services = ctx.packageManager.queryIntentServices(
                Intent(SERVICE_INTERFACE),
                PackageManager.ResolveInfoFlags.of(0),
            ).map { ComponentName(it.serviceInfo.packageName, it.serviceInfo.name) }
                .filter { it.packageName != ctx.packageName }
            return listOf("com.google.android.tts", "com.google.android.as", "com.google.android.googlequicksearchbox")
                .firstNotNullOfOrNull { pkg -> services.firstOrNull { it.packageName == pkg } }
                ?: services.firstOrNull()
        }
    }
}
