package dev.jarvis.app.voice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.util.Base64
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import kotlin.math.sqrt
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

/**
 * Gapless playback of core TTS: one WAV (PCM16 mono) per sentence, written back-to-back
 * into a single streaming AudioTrack. Exposes an output level synchronized to the
 * playback head (not the write position) so the orb pulses with what you actually hear.
 */
class PcmPlayer(ctx: Context) {
    private val am = ctx.getSystemService(AudioManager::class.java)
    private val writer = Executors.newSingleThreadExecutor { r -> Thread(r, "jarvis-tts").apply { priority = Thread.MAX_PRIORITY } }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val _level = MutableStateFlow(0f)
    val level: StateFlow<Float> = _level.asStateFlow()
    private val _playing = MutableStateFlow(false)
    val playing: StateFlow<Boolean> = _playing.asStateFlow()

    /** Called on the main thread when the last chunk of a stream has been heard. */
    var onFinished: (() -> Unit)? = null

    @Volatile private var generation = 0
    @Volatile private var track: AudioTrack? = null
    private var trackRate = 0
    @Volatile private var framesWritten = 0L
    @Volatile private var finalQueued = false
    @Volatile private var lastChunkAt = 0L
    private val levels = ArrayList<Float>() // one value per LEVEL_MS of audio, guarded by itself
    private var ticker: Job? = null
    private var focus: AudioFocusRequest? = null

    // in-order delivery per stream
    private var currentStream: String? = null
    private var nextSeq = 0
    private val parked = sortedMapOf<Int, Pair<ByteArray, Boolean>>()
    private var parkedRate = 0

    fun enqueue(streamId: String, seq: Int, final: Boolean, sampleRate: Int, wavBase64: String) {
        val gen = generation
        writer.execute {
            if (gen != generation) return@execute
            if (streamId != currentStream) {
                currentStream = streamId
                nextSeq = 0
                parked.clear()
            }
            val bytes = runCatching { Base64.decode(wavBase64, Base64.DEFAULT) }.getOrNull() ?: return@execute
            parked[seq] = bytes to final
            parkedRate = sampleRate
            while (parked.containsKey(nextSeq)) {
                val (b, fin) = parked.remove(nextSeq)!!
                nextSeq++
                writeWav(b, parkedRate, fin, gen)
            }
        }
    }

    fun stop() {
        generation++
        finalQueued = false
        track?.runCatching {
            pause()
            flush()
        }
        writer.execute {
            parked.clear()
            currentStream = null
            releaseTrack()
        }
        finish(notify = false)
    }

    private fun writeWav(bytes: ByteArray, fallbackRate: Int, final: Boolean, gen: Int) {
        lastChunkAt = System.currentTimeMillis()
        val wav = Wav.parse(bytes, fallbackRate)
        val t = ensureTrack(wav.sampleRate) ?: return
        if (!_playing.value) {
            requestFocus()
            _playing.value = true
            startTicker()
        }
        // Precompute levels for this chunk, appended in playback order.
        val samples = ByteBuffer.wrap(bytes, wav.dataOffset, wav.dataLength).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val perSlice = wav.sampleRate * LEVEL_MS / 1000
        synchronized(levels) {
            var i = 0
            val n = samples.remaining()
            while (i < n) {
                val end = minOf(i + perSlice, n)
                var sum = 0.0
                for (k in i until end) {
                    val v = samples.get(k) / 32768.0
                    sum += v * v
                }
                levels += (sqrt(sum / (end - i).coerceAtLeast(1)) * 3.2).toFloat().coerceIn(0f, 1f)
                i = end
            }
        }
        var off = wav.dataOffset
        val end = wav.dataOffset + wav.dataLength
        val slice = (wav.sampleRate / 50) * 2 // 20 ms
        while (off < end && gen == generation) {
            val len = minOf(slice, end - off)
            val w = t.write(bytes, off, len, AudioTrack.WRITE_BLOCKING)
            if (w <= 0) break
            off += w
            framesWritten += w / 2
        }
        lastChunkAt = System.currentTimeMillis()
        if (final && gen == generation) finalQueued = true
    }

    private fun ensureTrack(rate: Int): AudioTrack? {
        track?.let { if (trackRate == rate) return it }
        releaseTrack()
        val min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val t = runCatching {
            AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(rate)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(maxOf(min * 4, rate / 2))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build()
        }.getOrNull() ?: return null
        t.play()
        track = t
        trackRate = rate
        framesWritten = 0
        synchronized(levels) { levels.clear() }
        return t
    }

    private fun releaseTrack() {
        track?.runCatching {
            stop()
            release()
        }
        track = null
        trackRate = 0
        framesWritten = 0
        synchronized(levels) { levels.clear() }
    }

    private fun startTicker() {
        ticker?.cancel()
        ticker = scope.launch {
            while (isActive) {
                delay(33)
                val t = track ?: continue
                val head = runCatching { t.playbackHeadPosition.toLong() and 0xffffffffL }.getOrDefault(0L)
                val idx = (head * 1000 / trackRate.coerceAtLeast(1) / LEVEL_MS).toInt()
                val lv = synchronized(levels) { levels.getOrNull(idx) ?: 0f }
                _level.value = _level.value * 0.35f + lv * 0.65f
                val drained = head >= framesWritten - 32
                val stalled = System.currentTimeMillis() - lastChunkAt > 6_000
                if (drained && (finalQueued || stalled)) {
                    finish(notify = true)
                    writer.execute { releaseTrack() }
                    break
                }
            }
        }
    }

    private fun finish(notify: Boolean) {
        val wasPlaying = _playing.value
        ticker?.cancel()
        ticker = null
        _level.value = 0f
        _playing.value = false
        finalQueued = false
        abandonFocus()
        if (notify && wasPlaying) scope.launch { onFinished?.invoke() }
    }

    private fun requestFocus() {
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .build()
        focus = req
        am.requestAudioFocus(req)
    }

    private fun abandonFocus() {
        focus?.let { am.abandonAudioFocusRequest(it) }
        focus = null
    }

    private companion object {
        const val LEVEL_MS = 20
    }
}

/** Minimal RIFF/WAVE reader: finds the fmt and data chunks; tolerates odd chunk layouts. */
internal object Wav {
    data class Info(val sampleRate: Int, val dataOffset: Int, val dataLength: Int)

    fun parse(b: ByteArray, fallbackRate: Int): Info {
        if (b.size < 12 || String(b, 0, 4, Charsets.US_ASCII) != "RIFF" || String(b, 8, 4, Charsets.US_ASCII) != "WAVE") {
            return Info(fallbackRate, 0, b.size - b.size % 2)
        }
        val bb = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        var rate = fallbackRate
        var pos = 12
        while (pos + 8 <= b.size) {
            val id = String(b, pos, 4, Charsets.US_ASCII)
            val size = bb.getInt(pos + 4)
            val body = pos + 8
            when (id) {
                "fmt " -> if (body + 8 <= b.size) rate = bb.getInt(body + 4)
                "data" -> {
                    val len = if (size <= 0 || body + size > b.size) b.size - body else size
                    return Info(rate, body, len - len % 2)
                }
            }
            pos = body + size + (size and 1)
        }
        return Info(rate, 44.coerceAtMost(b.size), (b.size - 44).coerceAtLeast(0) and 1.inv())
    }
}
