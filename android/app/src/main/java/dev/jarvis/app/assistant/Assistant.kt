package dev.jarvis.app.assistant

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.util.Log
import dev.jarvis.app.data.AppPrefs
import dev.jarvis.app.data.ReplyVoice
import dev.jarvis.app.net.Attachment
import dev.jarvis.app.net.AttachmentUpload
import dev.jarvis.app.net.BriefingResult
import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.RpcException
import dev.jarvis.app.net.ChatSendResult
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.EventMsg
import dev.jarvis.app.net.Events
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.ConnectionLostException
import dev.jarvis.app.net.NotConnectedException
import dev.jarvis.app.net.Sources
import dev.jarvis.app.net.TtsChunk
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.offline.OfflineAssistant
import dev.jarvis.app.offline.OfflineResponse
import dev.jarvis.app.offline.QuickAlarms
import dev.jarvis.app.alarms.PhoneAlarms
import dev.jarvis.app.tools.ToolOutcome
import dev.jarvis.app.voice.BeepMute
import dev.jarvis.app.voice.LocalTts
import dev.jarvis.app.voice.PcmPlayer
import dev.jarvis.app.voice.MidThought
import dev.jarvis.app.voice.SpeechInput
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import java.time.LocalDateTime
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class Phase { IDLE, LISTENING, THINKING, SPEAKING }

enum class Haptic { START, SUCCESS, REJECT, TICK }

/** A haptic and when it was asked for ([android.os.SystemClock.elapsedRealtime]). */
data class HapticCue(val kind: Haptic, val at: Long)

data class LocalConfirm(
    val id: String,
    val title: String,
    val detail: String,
    val risk: String,
    val approveLabel: String,
    val voice: Boolean,
    val run: suspend () -> ToolOutcome,
    /** The thread the request was asked in; the outcome goes there too. */
    val conversationId: String = ChatStore.LOCAL_ID,
)

/** A request held while the phone reaches the PC ([OfflineRouting.WAIT_MS] at most). */
data class PendingAsk(val text: String, val conversationId: String?, val desktopName: String, val voice: Boolean, val owner: String?)

/** An offline answer whose question can be sent to the PC later ("Send when PC is back"). */
data class HoldOffer(val userMessageId: String, val text: String, val threadId: String, val source: String, val askedAt: Long, val owner: String)

/**
 * The phone-side conversation brain: routes requests to core (online) or the on-device
 * offline assistant, runs the listen → think → speak loop, and handles barge-in.
 * One instance per process, shared by the main UI and the assistant overlay.
 */
class Assistant(
    private val app: Context,
    private val client: CoreClient,
    private val store: ChatStore,
    private val prefs: AppPrefs,
    private val offline: OfflineAssistant,
    val outbox: Outbox,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _phase = MutableStateFlow(Phase.IDLE)
    val phase: StateFlow<Phase> = _phase.asStateFlow()
    private val _level = MutableStateFlow(0f)
    val level: StateFlow<Float> = _level.asStateFlow()
    private val _partial = MutableStateFlow("")
    val partial: StateFlow<String> = _partial.asStateFlow()
    private val _notices = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val notices: SharedFlow<String> = _notices.asSharedFlow()

    /** Show a short transient notice on whichever Argus surface is visible. */
    fun notice(text: String) {
        _notices.tryEmit(text)
    }
    // The last cue is replayed, so a surface that is still being drawn (the Assist sheet opened cold, which starts
    // listening in its first frame) still gets the "listening" buzz; JarvisChrome drops cues older than 1.5 s.
    private val _haptics = MutableSharedFlow<HapticCue>(replay = 1, extraBufferCapacity = 8)
    val haptics: SharedFlow<HapticCue> = _haptics.asSharedFlow()

    private fun buzz(kind: Haptic) {
        _haptics.tryEmit(HapticCue(kind, android.os.SystemClock.elapsedRealtime()))
    }
    private val _localConfirm = MutableStateFlow<LocalConfirm?>(null)
    val localConfirm: StateFlow<LocalConfirm?> = _localConfirm.asStateFlow()

    /** Requests waiting for the PC to connect, oldest first. Shown as "Connecting to <PC>…" under the text. */
    private val _pending = MutableStateFlow<List<PendingAsk>>(emptyList())
    val pending: StateFlow<List<PendingAsk>> = _pending.asStateFlow()

    /** Requests on their way: being sent, held for the connection, or being answered on the phone. */
    private val _sendingCount = MutableStateFlow(0)
    /** True until everything asked so far has reached the PC (or been answered on the phone). */
    val sending: Flow<Boolean> = combine(_pending, _sendingCount) { p, n -> p.isNotEmpty() || n > 0 }
    private var waitJob: Job? = null
    /** Sending what was held, one after another (Stop ends it). */
    private var dispatchJob: Job? = null

    /** True while the assistant overlay is showing (keeps the connection wanted). */
    val overlayActive = MutableStateFlow(false)

    /** Turns this phone started that the PC hasn't finished answering (their replies may become notifications). */
    val ownTurns = OwnTurns()
    private val _turnsInFlight = MutableStateFlow(false)
    /** Keeps the connection wanted until this phone's replies are in. */
    val turnsInFlight: StateFlow<Boolean> = _turnsInFlight.asStateFlow()
    private var inFlightCheck: Job? = null
    private val _ownReplies = MutableSharedFlow<Pair<ChatMessage, OwnTurns.Entry>>(extraBufferCapacity = 16)
    /** A reply to one of this phone's turns finished (the PC's, or one the phone answered itself). */
    val ownReplies: SharedFlow<Pair<ChatMessage, OwnTurns.Entry>> = _ownReplies.asSharedFlow()

    /** Offline answers (by their message id) that offer "Send when PC is back". */
    private val _holdOffers = MutableStateFlow<Map<String, HoldOffer>>(emptyMap())
    val holdOffers: StateFlow<Map<String, HoldOffer>> = _holdOffers.asStateFlow()

    /** Verify builds: sends held messages somewhere other than the PC. */
    @Volatile var heldSender: (suspend (HeldMessage, List<AttachmentUpload>) -> SendOutcome)? = null

    private val speech by lazy {
        SpeechInput(app).also {
            it.onEvent = ::onSpeech
            it.wantsHeadset = { prefs.prefs.value.headsetMic }
        }
    }
    private val player = PcmPlayer(app)

    /** A spoken request the recognizer cut off mid-thought, heard over a second (or third) listen. */
    private val request = MidThought.Request()
    private val ambientRequest = MidThought.Request()
    /** The user tapped stop: the listen ends as it is, even mid-thought. */
    private var stopTapped = false
    private val localTts by lazy { LocalTts(app) }

    private class Turn(
        val voice: Boolean,
        /** Client-generated request id: makes resends idempotent, cancels before the ack, tags its audio. */
        val id: String = UUID.randomUUID().toString().replace("-", ""),
        var cancelled: Boolean = false,
        val wantAudio: Boolean,
        var conversationId: String? = null,
        var userMessageId: String? = null,
        var assistantMessageId: String? = null,
        var gotAudio: Boolean = false,
        var done: Boolean = false,
        /** Finish on any assistant reply in [conversationId] (the briefing has no message id up front). */
        val anyReply: Boolean = false,
        /** A follower's reply that finished before its turn came (handled when it does). */
        var finished: ChatMessage? = null,
    )

    private var turn: Turn? = null
    /**
     * Turns sent right behind [turn] (several things said while the PC was being reached), oldest first. Each
     * becomes [turn] when the one before it has finished and been spoken, so every answer is heard, in order.
     */
    private val followers = ArrayDeque<Turn>()
    private val doneMessages = LinkedHashMap<String, ChatMessage>()
    private val bargedStreams = HashSet<String>()
    /** Untagged audio (voice.speak previews) is accepted only inside this window. */
    private var acceptAudioUntil = 0L
    /** The only request whose tagged tts.chunk audio may play; cleared on barge-in. */
    private var audioTurn: Turn? = null
    private var playingStream: String? = null
    private var watchdog: Job? = null
    private var fallbackJob: Job? = null
    private val ttsCreated = MutableStateFlow(false)
    /** The reply being spoken asked something: listen again once it has been said (FollowUp). */
    private var followUpArmed = false
    /** The mic is open for a follow-up: it closes quietly if nothing is said. */
    private var followUpListen = false
    private var followUpJob: Job? = null

    // ───────── Always-on listening (1.15): only while an Argus screen is up; off after a restart ─────────
    private val _alwaysOn = MutableStateFlow(false)
    /** Always-on listening is switched on (held sphere, Settings → Voice, "keep listening"). */
    val alwaysOn: StateFlow<Boolean> = _alwaysOn.asStateFlow()
    /** Set from the process lifecycle: an Argus screen is up. Leaving it switches always-on off. */
    val onScreen = MutableStateFlow(false)
    private val _ambient = MutableStateFlow(false)
    /** An always-on listen is open right now (the phase stays IDLE: nothing on screen until something is taken). */
    val ambient: StateFlow<Boolean> = _ambient.asStateFlow()
    private var ambientJob: Job? = null
    private var ambientUnmute: Job? = null
    /** Recognizer errors in a row (not the usual "nothing heard"); too many and always-on switches itself off. */
    private var ambientErrors = 0
    private val beeps by lazy { BeepMute(app) }
    private var lastSpokeAt = 0L
    private var lastTakenAt = 0L
    private var lastStrongAt = 0L
    private var lastAskedQuestion = false
    /** What was said to and by Argus lately, for "continuing the topic" (AlwaysOn.TOPIC_MS). */
    private val topic = ArrayDeque<Pair<Long, String>>()

    init {
        store.onEvent = { ev ->
            scope.launch { if (ev.session == null || ev.session === client.connected) onCoreEvent(ev) }
        }
        scope.launch {
            var previous = client.owner
            client.pairing.collect { pairing ->
                if (previous == pairing?.owner) return@collect
                previous = pairing?.owner
                // Forget only local tracking. Never send cancellation RPCs for A through B.
                _pending.value = emptyList()
                _holdOffers.value = emptyMap()
                _localConfirm.value = null
                waitJob?.cancel()
                waitJob = null
                dispatchJob?.cancel()
                watchdog?.cancel()
                followers.clear()
                doneMessages.clear()
                topic.clear()
                ownTurns.clear()
                updateInFlight()
                newConversation()
            }
        }
        // A chat this phone is waiting on stays cached, so its reply has somewhere to land.
        store.keepThread = { id -> ownTurns.owns(id, System.currentTimeMillis()) }
        restoreHeld()
        // Back in reach: a reply that finished while the socket was down never sent "message done" here.
        scope.launch {
            client.state.map { it is ConnState.Connected }.distinctUntilChanged().collect { up -> if (up) recoverReplies() }
        }
        // The answer before has finished (and been spoken): the next one said in a row takes its turn.
        // (After a yield: "stop speaking, start listening" passes through IDLE on the way to LISTENING.)
        scope.launch {
            _phase.collect {
                if (it == Phase.IDLE) {
                    yield()
                    promoteNext()
                }
            }
        }
        player.onFinished = { spokenToTheEnd() }
        scope.launch {
            combine(_phase, speech.level, player.level, ttsLevel()) { p, mic, out, loc ->
                when (p) {
                    Phase.LISTENING -> mic
                    Phase.SPEAKING -> maxOf(out, loc)
                    else -> 0f
                }
            }.collect { _level.value = it }
        }
        // Always-on: listen whenever nothing else is going on; off as soon as no Argus screen is up.
        scope.launch {
            var before = Phase.IDLE
            combine(_alwaysOn, _phase, onScreen) { on, p, screen -> Triple(on, p, screen) }.collect { (on, p, screen) ->
                if (before == Phase.SPEAKING && p != Phase.SPEAKING) lastSpokeAt = System.currentTimeMillis()
                before = p
                if (on && !screen) {
                    setAlwaysOn(false, quiet = true)
                    return@collect
                }
                if (on && p == Phase.IDLE) scheduleAmbient() else stopAmbient(speaking = p == Phase.SPEAKING)
            }
        }
    }

    private fun ttsLevel() = MutableStateFlow(0f).also { proxy ->
        scope.launch {
            // Defer creating the TTS engine until something actually speaks.
            ttsCreated.collect { created -> if (created) localTts.level.collect { proxy.value = it } }
        }
    }

    private fun tts(): LocalTts {
        ttsCreated.value = true
        store.settings.value?.persona?.voice?.let { localTts.follow(it) }
        return localTts
    }

    /** Warm up the TTS engine so the first offline reply isn't delayed. */
    fun prewarm() {
        tts()
    }

    val isOnline: Boolean get() = client.state.value is ConnState.Connected

    // ───────────────────────────── Input ─────────────────────────────

    fun hasMicPermission() = app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    fun startListening() {
        if (!hasMicPermission()) {
            _notices.tryEmit("Argus needs microphone access to listen.")
            return
        }
        stopSpeaking()
        endFollowUp()
        stopAmbient()
        request.reset()
        stopTapped = false
        _partial.value = ""
        _phase.value = Phase.LISTENING
        buzz(Haptic.START)
        speech.start()
    }

    // ───────────────────────────── Always-on listening ─────────────────────────────

    /**
     * Switches always-on listening (the held sphere, Settings → Voice, "keep listening"). Only with the mic allowed and
     * an Argus screen up; leaving the app, locking the phone or restarting it switches it off. Returns the new state.
     */
    fun setAlwaysOn(on: Boolean, quiet: Boolean = false): Boolean {
        if (on == _alwaysOn.value) return on
        if (on) {
            if (!hasMicPermission()) {
                _notices.tryEmit("Argus needs microphone access to listen.")
                return false
            }
            if (!onScreen.value) return false
            ambientErrors = 0
            _alwaysOn.value = true
            // The recognizer's start and stop tones, once per utterance, would be constant (BeepMute).
            beeps.mute(android.media.AudioManager.STREAM_SYSTEM)
        } else {
            _alwaysOn.value = false
            stopAmbient()
            beeps.unmuteAll()
        }
        if (!quiet) buzz(if (on) Haptic.START else Haptic.TICK)
        Log.i(TAG, "always-on listening ${if (on) "on" else "off"}")
        return on
    }

    fun toggleAlwaysOn(): Boolean = setAlwaysOn(!_alwaysOn.value)

    /** Opens an always-on listen once things are quiet (after Argus's own voice has died away). */
    private fun scheduleAmbient(after: Long = 150) {
        if (_ambient.value || ambientJob?.isActive == true) return
        val echo = lastSpokeAt + AlwaysOn.ECHO_TAIL_MS - System.currentTimeMillis()
        ambientJob = scope.launch {
            delay(maxOf(after, echo))
            startAmbient()
        }
    }

    private fun startAmbient() {
        if (!_alwaysOn.value || !onScreen.value || _phase.value != Phase.IDLE || _ambient.value) return
        if (!hasMicPermission()) {
            setAlwaysOn(false)
            return
        }
        ambientUnmute?.cancel()
        _ambient.value = true
        beeps.mute(android.media.AudioManager.STREAM_MUSIC)
        speech.start(ambient = true)
    }

    /** Ends an always-on listen (something else is happening, or it was switched off). [speaking]: media back at once. */
    private fun stopAmbient(speaking: Boolean = false) {
        ambientRequest.reset()
        ambientJob?.cancel()
        ambientJob = null
        if (_ambient.value) {
            _ambient.value = false
            speech.cancel()
        }
        if (speaking) {
            ambientUnmute?.cancel()
            beeps.unmute(android.media.AudioManager.STREAM_MUSIC)
        } else {
            releaseMediaSoon()
        }
    }

    /** Media back a moment after the recognizer's stop tone, and always before Argus can speak. */
    private fun releaseMediaSoon() {
        ambientUnmute?.cancel()
        ambientUnmute = scope.launch {
            delay(250)
            if (!_ambient.value) beeps.unmute(android.media.AudioManager.STREAM_MUSIC)
        }
    }

    private fun onAmbient(e: SpeechInput.Event) {
        when (e) {
            SpeechInput.Event.Ready, is SpeechInput.Event.Partial -> Unit // nothing on screen until something is taken
            is SpeechInput.Event.Final -> {
                speech.cancel()
                _ambient.value = false
                ambientErrors = 0
                // Cut off mid-thought: listen again at once and judge the whole thing (nothing shown meanwhile, since
                // it may be the TV).
                val answering = lastAskedQuestion && System.currentTimeMillis() - lastSpokeAt < AlwaysOn.RECENT_MS
                val text = ambientRequest.final(e.text, lone = !answering) ?: return scheduleAmbient(0)
                takeAmbient(text)
            }
            is SpeechInput.Event.Error -> {
                speech.cancel()
                _ambient.value = false
                // The listen after a cut-off heard nothing more: judge what was said.
                val before = ambientRequest.silence()
                if (before.isNotEmpty() && e.code in SILENT_FOLLOW_UP_ERRORS) return takeAmbient(before)
                when (e.code) {
                    // Retrying can't fix these: say why and stop.
                    android.speech.SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS,
                    android.speech.SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                    android.speech.SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> {
                        setAlwaysOn(false)
                        _notices.tryEmit("Stopped listening. ${e.message}")
                        return
                    }
                    // Nothing (or nothing clear) was said: listen again at once.
                    android.speech.SpeechRecognizer.ERROR_NO_MATCH, android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> scheduleAmbient(100)
                    else -> {
                        ambientErrors++
                        if (ambientErrors >= 6) {
                            setAlwaysOn(false)
                            _notices.tryEmit("Stopped listening: speech recognition keeps failing.")
                            return
                        }
                        scheduleAmbient(minOf(5_000L, 400L * ambientErrors))
                    }
                }
            }
        }
    }

    /** An always-on utterance, whole: a mode command, something for Argus, or the room talking. */
    private fun takeAmbient(text: String) {
        val now = System.currentTimeMillis()
        val name = assistantName()
        val mode = AlwaysOn.command(text, name)
        if (mode != null) {
            releaseMediaSoon()
            modeByVoice(mode == AlwaysOn.Mode.ON)
            return
        }
        val v = AlwaysOn.verdict(text, AlwaysOn.context(text, now, name, lastSpokeAt, lastTakenAt, lastStrongAt, lastAskedQuestion, topicNow(now)))
        if (!v.take) {
            // Whatever was said in the room stays out of the log.
            Log.d(TAG, "always-on: not for Argus (${v.why})")
            scheduleAmbient(100)
            return
        }
        Log.i(TAG, "always-on: taken (${v.why}, ${text.length} chars)")
        heard(text, now, v.strong)
        releaseMediaSoon()
        buzz(Haptic.TICK)
        _partial.value = text
        submit(text, voice = true)
    }

    /** "Keep listening" / "stop listening" said to the phone: switches the phone's own always-on, with a short line. */
    private fun modeByVoice(on: Boolean) {
        val was = _alwaysOn.value
        val now = setAlwaysOn(on)
        val line = when {
            on && !now -> return
            on && was -> "I'm already listening."
            on -> "Okay, I'll keep listening while I'm open."
            was -> "Okay, I'll stop listening."
            else -> "I wasn't listening all the time."
        }
        sayShort(line)
    }

    /** Something clearly or loosely meant for Argus was heard (always-on's context). */
    private fun heard(text: String, now: Long, strong: Boolean) {
        lastTakenAt = now
        if (strong) lastStrongAt = now
        addTopic(text, now)
    }

    private fun addTopic(text: String, now: Long) {
        topic.addLast(now to text.take(400))
        while (topic.size > 6) topic.removeFirst()
    }

    private fun topicNow(now: Long): List<String> = topic.filter { now - it.first < AlwaysOn.TOPIC_MS }.map { it.second }

    /** A spoken reply finished on its own (not stopped): listen again if it asked something. */
    private fun spokenToTheEnd() {
        if (_phase.value != Phase.SPEAKING) return
        _phase.value = Phase.IDLE
        val again = followUpArmed
        followUpArmed = false
        // Only with an Argus screen up, nothing else waiting its turn, and the mic allowed.
        if (!again || !dev.jarvis.app.tools.AppVisibility.foreground || turn != null || followers.isNotEmpty() || !hasMicPermission()) return
        scope.launch {
            yield() // let the next turn in line (if any) take IDLE first
            if (_phase.value != Phase.IDLE || turn != null) return@launch
            _partial.value = ""
            request.reset()
            stopTapped = false
            _phase.value = Phase.LISTENING
            buzz(Haptic.TICK)
            followUpListen = true
            speech.start()
            followUpJob = scope.launch {
                delay(FollowUp.LISTEN_MS)
                // Nothing said: close the mic without a word.
                if (followUpListen && _phase.value == Phase.LISTENING && _partial.value.isBlank()) {
                    speech.cancel()
                    endFollowUp()
                    _phase.value = Phase.IDLE
                }
            }
        }
    }

    private fun endFollowUp() {
        followUpListen = false
        followUpJob?.cancel()
        followUpJob = null
    }

    fun stopListening() {
        if (_phase.value == Phase.LISTENING) {
            stopTapped = true
            speech.stop()
        }
    }

    fun cancelListening() {
        if (_phase.value == Phase.LISTENING) {
            request.reset()
            endFollowUp()
            speech.cancel()
            _phase.value = Phase.IDLE
        }
    }

    /** The orb / mic button: one control for the whole loop. */
    fun orbTapped() {
        when (_phase.value) {
            Phase.IDLE -> startListening()
            Phase.LISTENING -> stopListening()
            Phase.THINKING -> cancelTurn()
            Phase.SPEAKING -> interrupt()
        }
    }

    /** Barge-in: stop speaking immediately. */
    fun interrupt() {
        // Stop talking means the answers queued up behind this one too (they're still in the chat).
        followers.clear()
        stopSpeaking()
        buzz(Haptic.TICK)
        _phase.value = Phase.IDLE
    }

    private fun stopSpeaking() {
        followUpArmed = false
        fallbackJob?.cancel()
        acceptAudioUntil = 0
        audioTurn = null
        // Bar the interrupted stream so its late chunks can't leak into the next reply.
        playingStream?.let { bargedStreams += it }
        playingStream = null
        turn?.let { it.done = true }
        player.stop()
        if (ttsCreated.value) localTts.stop()
        if (_phase.value == Phase.SPEAKING) _phase.value = Phase.IDLE
    }

    private fun cancelTurn() {
        if (_pending.value.isNotEmpty()) {
            waitJob?.cancel()
            waitJob = null
            _pending.value = emptyList()
        }
        dispatchJob?.cancel()
        dispatchJob = null
        val t = turn
        turn = null
        // Stop means all of it: the ones said in a row behind it too.
        val behind = followers.toList()
        followers.clear()
        watchdog?.cancel()
        _phase.value = Phase.IDLE
        buzz(Haptic.TICK)
        for (f in behind) cancelOnPc(f)
        if (t == null) return
        cancelOnPc(t)
    }

    private fun cancelOnPc(t: Turn) {
        t.cancelled = true
        ownTurns.dropped(t.id)
        updateInFlight()
        if (audioTurn === t) audioTurn = null
        // By request id, so it works even before chat.send was acknowledged (core remembers the
        // cancel and refuses the send if it arrives later).
        scope.launch {
            runCatching {
                client.rpc(
                    Methods.CHAT_CANCEL,
                    buildJsonObject {
                        // The briefing has no request id of ours; cancel it by conversation.
                        if (t.anyReply && t.conversationId != null) put("conversationId", t.conversationId) else put("clientTurnId", t.id)
                    },
                )
            }
        }
    }

    private fun onSpeech(e: SpeechInput.Event) {
        if (_ambient.value) return onAmbient(e)
        when (e) {
            SpeechInput.Event.Ready -> Unit
            is SpeechInput.Event.Partial -> {
                _partial.value = request.shown(e.text)
                followUpJob?.cancel() // they're answering: no cut-off
            }
            is SpeechInput.Event.Final -> {
                speech.cancel()
                // Answering the question Argus just asked: one word ("Text", "Will") is a whole answer.
                val answering = followUpListen
                endFollowUp()
                // "Set my alarm for…": they haven't finished. Listen again and join the pieces (twice at most).
                val text = request.final(e.text, mayWait = !stopTapped && _phase.value == Phase.LISTENING, lone = !answering)
                if (text == null) {
                    _partial.value = request.heard
                    speech.start()
                    return
                }
                stopTapped = false
                _partial.value = text
                // "Keep listening" / "stop listening": the phone's own always-on, not a question for the PC.
                AlwaysOn.command(text, assistantName())?.let { mode ->
                    _partial.value = ""
                    if (_phase.value == Phase.LISTENING) _phase.value = Phase.IDLE
                    modeByVoice(mode == AlwaysOn.Mode.ON)
                    return
                }
                heard(text, System.currentTimeMillis(), strong = true)
                submit(text, voice = true)
            }
            is SpeechInput.Event.Error -> {
                speech.cancel()
                // The extra listen after a cut-off heard nothing more: send what was said.
                val before = request.silence()
                if (before.isNotEmpty() && _phase.value == Phase.LISTENING) {
                    endFollowUp()
                    stopTapped = false
                    _partial.value = before
                    heard(before, System.currentTimeMillis(), strong = true)
                    submit(before, voice = true)
                    return
                }
                val quiet = followUpListen && e.code in SILENT_FOLLOW_UP_ERRORS
                endFollowUp()
                if (_phase.value == Phase.LISTENING) _phase.value = Phase.IDLE
                _partial.value = ""
                // Not answering a follow-up isn't a failure.
                if (quiet) return
                _notices.tryEmit(e.message)
                buzz(Haptic.REJECT)
            }
        }
    }

    fun newConversation() {
        stopSpeaking()
        turn = null
        _partial.value = ""
        store.setCurrent(null)
        _phase.value = Phase.IDLE
    }

    /**
     * The phone's model picker: the model for new chats from this phone and, when a chat is on screen, for
     * that chat too (pinned on the PC, so every device shows it). null = follow the PC's default.
     */
    fun pickModel(provider: String?, model: String?) {
        prefs.update { it.copy(provider = provider, model = model) }
        val current = store.currentId.value?.takeIf { it != ChatStore.LOCAL_ID } ?: return
        scope.launch {
            runCatching { store.setModel(current, provider, model) }
                .onFailure { Log.w(TAG, "conversations.setModel failed (PC before 1.5?)", it) }
        }
    }

    /** When the user last asked something (used to start fresh conversations in the overlay). */

    var lastActivityAt = 0L
        private set

    /** Set by the Assist sheet while it can show over the lock screen; see [dev.jarvis.app.assist.LockedAsk]. */
    interface LockGate {
        fun locked(): Boolean
        /** Ask for the unlock; [then] runs once the phone is unlocked (never if it isn't). */
        fun unlockThen(then: () -> Unit)
    }

    @Volatile var lockGate: LockGate? = null

    /** The sheet is over the lock screen right now. */
    private fun lockedNow(): Boolean = lockGate?.locked() == true

    /**
     * Over the lock screen, the PC must enforce what a locked phone may ask (chat.send `locked`, which an older core
     * ignores, and a phone counts as the PC there). With an older PC, nothing but the phone's own alarms and timers
     * goes while locked: the ask is sent once the phone is unlocked instead. True when it was held back.
     */
    private fun holdForOldPc(text: String, voice: Boolean): Boolean {
        val gate = lockGate?.takeIf { it.locked() } ?: return false
        val state = client.state.value
        if (state !is ConnState.Connected || state.lockedTurns) return false
        if (_phase.value == Phase.LISTENING || _phase.value == Phase.THINKING) _phase.value = Phase.IDLE
        _notices.tryEmit(UNLOCK_FOR_THAT)
        gate.unlockThen { submit(text, voice) }
        return true
    }

    /** Runs [action] now, or after the unlock when the Assist sheet is over the lock screen. */
    fun whenUnlocked(action: () -> Unit) {
        val gate = lockGate?.takeIf { it.locked() } ?: return action()
        gate.unlockThen(action)
    }

    fun submit(raw: String, voice: Boolean) {
        val text = raw.trim()
        if (text.isEmpty()) return
        // Over the lock screen only a few everyday asks go straight through; the rest are sent once unlocked.
        val gate = lockGate
        if (gate != null && gate.locked() && !dev.jarvis.app.assist.LockedAsk.allowed(text, assistantName())) {
            if (_phase.value == Phase.LISTENING) _phase.value = Phase.IDLE
            _notices.tryEmit("Unlock your phone to send that.")
            gate.unlockThen { submit(text, voice) }
            return
        }
        lastActivityAt = System.currentTimeMillis()
        stopSpeaking()
        val state = client.state.value
        val route = OfflineRouting.route(state)
        // Alarms and timers: set on the phone at once, whether or not the PC is there (it hears about them).
        if (route != OfflineRouting.Route.OFFLINE && QuickAlarms.match(text, LocalDateTime.now(), assistantName()) != null) {
            submitOffline(text, voice, report = true)
            return
        }
        when (route) {
            OfflineRouting.Route.ONLINE -> if (!holdForOldPc(text, voice)) submitOnline(text, voice)
            OfflineRouting.Route.WAIT -> submitWhenConnected(text, voice, desktopName(state).orEmpty())
            OfflineRouting.Route.OFFLINE -> {
                // Answer here now, and give the PC another go in the background.
                if (state is ConnState.Offline && !state.needsRepair) client.reconnectNow()
                submitOffline(text, voice)
            }
        }
    }

    /**
     * The PC is being reached (app just opened, network changed, connection dropped): hold the request up to
     * [OfflineRouting.WAIT_MS], then send it, or answer it on the phone if the PC still isn't there.
     */
    private fun submitWhenConnected(text: String, voice: Boolean, pcName: String) {
        val chat = store.currentId.value
        _pending.value = _pending.value + PendingAsk(text, chat, pcName, voice, client.owner)
        _phase.value = Phase.THINKING
        if (waitJob?.isActive == true) return
        client.reconnectNow()
        waitJob = scope.launch {
            withTimeoutOrNull(OfflineRouting.WAIT_MS) { client.state.first { OfflineRouting.settled(it) } }
            val asks = _pending.value.filter { it.owner == client.owner }
            _pending.value = emptyList()
            waitJob = null
            _phase.value = Phase.IDLE
            if (asks.isEmpty()) return@launch
            // Each goes to the chat it was typed in, even if the screen moved on meanwhile.
            if (!isOnline) {
                for (ask in asks) submitOffline(ask.text, ask.voice, OfflineRouting.target(ask.conversationId))
                return@launch
            }
            // In order, one tracked turn each; each waits for the PC to take the one before (so they keep their
            // order, and follow-ups to a new chat land in that chat instead of starting more).
            dispatchJob = coroutineContext[Job]
            var started: String? = null
            asks.forEachIndexed { i, ask ->
                if (ask.owner != client.owner || holdForOldPc(ask.text, ask.voice)) return@forEachIndexed
                val chat = ask.conversationId ?: started
                var accepted: String? = null
                val job = submitOnline(ask.text, ask.voice, chat, follow = i > 0, onAccepted = { accepted = it.conversationId })
                withTimeoutOrNull(60_000) { job.join() }
                if (ask.conversationId == null && started == null) started = accepted
            }
        }
    }

    private fun desktopName(state: ConnState): String? = when (state) {
        is ConnState.Offline -> state.desktopName
        is ConnState.Connecting -> state.desktopName
        is ConnState.Idle -> state.desktopName
        is ConnState.Rejected -> state.desktopName
        is ConnState.Connected -> state.desktopName
        ConnState.Unpaired -> null
    }

    // ───────────────────────────── Online ─────────────────────────────

    /** [chat]: the chat it's asked in (null = a new one). [follow]: it was said right after another still pending. */
    private fun submitOnline(
        text: String,
        voice: Boolean,
        chat: String? = store.currentId.value,
        follow: Boolean = false,
        onAccepted: (ChatSendResult) -> Unit = {},
        files: List<AttachmentUpload> = emptyList(),
    ): Job {
        val p = prefs.prefs.value
        val wantAudio = voice && p.speakReplies && p.replyVoice == ReplyVoice.CORE
        val t = Turn(voice = voice, wantAudio = wantAudio)
        val current = chat?.takeIf { it != ChatStore.LOCAL_ID }
        val params = buildJsonObject {
            current?.let { put("conversationId", it) }
            put("text", text)
            put("source", if (voice) Sources.PHONE_VOICE else Sources.PHONE_TEXT)
            // The phone's pick only starts a NEW chat on it. Sending it with every message re-pinned chats
            // started elsewhere (and threw away their session); a chat's own model lives on the PC.
            if (current == null) {
                p.provider?.let { put("provider", it) }
                p.model?.let { put("model", it) }
            }
            put("wantAudio", wantAudio)
            put("clientTurnId", t.id)
            // Still locked: the PC runs only what a locked phone may ask (core/src/locked.ts).
            if (lockedNow()) put("locked", true)
            if (files.isNotEmpty()) put("files", WireJson.encodeToJsonElement(ListSerializer(AttachmentUpload.serializer()), files))
        }
        trackOwn(t, text)
        return runTurn(
            t, Methods.CHAT_SEND, params, idempotent = true,
            openedIn = chat, follow = follow,
            timeoutMs = if (files.isEmpty()) 20_000 else 90_000,
            // Files can't be answered on the phone: they wait for the PC instead.
            onNotConnected = { if (files.isEmpty()) submitOffline(text, voice, OfflineRouting.target(chat)) else holdShare(text, files, chat) },
            onAccepted = onAccepted,
        )
    }

    /**
     * The composer's attach button: [text] (may be empty) with [files], into the chat on screen (a new one from Home).
     * With the PC out of reach they're held and sent when it's back, like a share.
     */
    fun submitWithFiles(raw: String, files: List<AttachmentUpload>) {
        val text = raw.trim()
        if (text.isEmpty() && files.isEmpty()) return
        if (files.isEmpty()) return submit(text, voice = false)
        lastActivityAt = System.currentTimeMillis()
        stopSpeaking()
        if (OfflineRouting.route(client.state.value) == OfflineRouting.Route.ONLINE) {
            submitOnline(text, voice = false, files = files)
        } else {
            if (client.owner == null) return notice("Pair with your PC before sending files.")
            holdShare(text, files, store.currentId.value)
            _notices.tryEmit("Your PC is out of reach. That will be sent when it's back.")
        }
    }

    /**
     * Sends shared text/files as a new conversation (source "phone-share"). [onAccepted] gets the
     * conversation id once the PC has the message; [onFailed] a sentence to show.
     */
    fun submitShare(
        text: String,
        files: List<AttachmentUpload>,
        onAccepted: (String) -> Unit,
        onFailed: (String) -> Unit,
        onUnreachable: () -> Unit = { onFailed("Your PC is out of reach. Try again when Argus is connected.") },
    ) {
        lastActivityAt = System.currentTimeMillis()
        stopSpeaking()
        val p = prefs.prefs.value
        val t = Turn(voice = false, wantAudio = false)
        val params = buildJsonObject {
            put("text", text)
            put("source", Sources.PHONE_SHARE)
            p.provider?.let { put("provider", it) }
            p.model?.let { put("model", it) }
            put("clientTurnId", t.id)
            if (files.isNotEmpty()) put("files", WireJson.encodeToJsonElement(ListSerializer(AttachmentUpload.serializer()), files))
        }
        trackOwn(t, text)
        runTurn(
            t, Methods.CHAT_SEND, params, idempotent = true,
            openedIn = store.currentId.value,
            timeoutMs = if (files.isEmpty()) 20_000 else 90_000,
            onNotConnected = onUnreachable,
            onAccepted = { onAccepted(it.conversationId) },
            onFailed = onFailed,
        )
    }

    /** Answers the conversation's last message again (chat.retry). */
    fun retry(conversationId: String) {
        if (!isOnline) {
            _notices.tryEmit("Connect to your PC to try again.")
            return
        }
        lastActivityAt = System.currentTimeMillis()
        stopSpeaking()
        val t = Turn(voice = false, wantAudio = false)
        store.setCurrent(conversationId)

        val params = buildJsonObject {
            put("conversationId", conversationId)
            // Answer again on the chat's own model (the PC knows it), not the phone's pick.
            put("wantAudio", false)
        }
        // chat.retry has no request id, so a lost acknowledgement must not be replayed.
        trackOwn(t, "")
        runTurn(t, Methods.CHAT_RETRY, params, idempotent = false, openedIn = conversationId, onNotConnected = { _notices.tryEmit("Connect to your PC to try again.") })
    }

    /**
     * "Brief me": runs the briefing on the PC and shows it here. Speaks it when the phone speaks
     * replies. [onStarted] gets the briefing's conversation id.
     */
    fun briefMe(onStarted: (String) -> Unit = {}) {
        if (!isOnline) {
            _notices.tryEmit("Connect to your PC for a briefing.")
            return
        }
        lastActivityAt = System.currentTimeMillis()
        stopSpeaking()
        val p = prefs.prefs.value
        val wantAudio = p.speakReplies && p.replyVoice == ReplyVoice.CORE
        val t = Turn(voice = p.speakReplies, wantAudio = wantAudio, anyReply = true)
        turn = t
        if (wantAudio) {
            audioTurn = t
            // Briefing audio isn't tagged with a request id: accept untagged chunks for a while.
            acceptAudioUntil = System.currentTimeMillis() + 180_000
        }
        _phase.value = Phase.THINKING
        armWatchdog()
        trackOwn(t, "")
        scope.launch {
            try {
                val res = client.rpc(Methods.BRIEFING_RUN, buildJsonObject { put("wantAudio", wantAudio) }, timeoutMs = 30_000)
                    ?.let { WireJson.decodeFromJsonElement(BriefingResult.serializer(), it) }
                    ?: throw IllegalStateException("Empty reply from PC")
                if (t.cancelled || turn !== t) return@launch
                t.conversationId = res.conversationId
                ownTurns.accepted(t.id, res.conversationId, null, System.currentTimeMillis(), anyReply = true)
                store.setCurrent(res.conversationId)
                onStarted(res.conversationId)
                doneMessages.values.lastOrNull { it.conversationId == res.conversationId }?.let {
                    ownDone(it)
                    onAssistantDone(t, it)
                }
            } catch (e: Exception) {
                ownTurns.dropped(t.id)
                updateInFlight()
                if (turn !== t) return@launch
                turn = null
                if (audioTurn === t) audioTurn = null
                acceptAudioUntil = 0
                _phase.value = Phase.IDLE
                _notices.tryEmit(if (e is RpcException) "The briefing didn't start: ${e.message}" else "Couldn't reach your PC for the briefing.")
                buzz(Haptic.REJECT)
            }
        }
    }

    /**
     * Sends [t] and follows it until the PC has it. [openedIn]: the chat on screen when it was asked; the screen
     * moves to the turn's chat only if it's still there. [follow]: queue behind the turn already in progress.
     * Returns the job, done once the PC has taken it (or it failed for good).
     */
    private fun runTurn(
        t: Turn,
        method: String,
        params: JsonObject,
        idempotent: Boolean,
        openedIn: String?,
        follow: Boolean = false,
        timeoutMs: Long = 20_000,
        onNotConnected: () -> Unit,
        onAccepted: (ChatSendResult) -> Unit = {},
        onFailed: (String) -> Unit = {},
    ): Job {
        if (follow && turn != null) {
            followers.addLast(t)
        } else {
            turn = t
            if (t.wantAudio) audioTurn = t
            _phase.value = Phase.THINKING
            armWatchdog()
        }
        /** Stop tracking it here (the screen and the voice). True when it was the turn in progress. */
        fun release(): Boolean {
            followers.remove(t)
            if (turn !== t) return false
            turn = null
            if (audioTurn === t) audioTurn = null
            _phase.value = Phase.IDLE
            promoteNext()
            return true
        }
        fun fail(message: String, mayFinish: Boolean = false) {
            // A turn the PC may still finish keeps its notification; one it refused doesn't. One whose acknowledgement
            // never came can't be matched to its reply anyway, so it doesn't hold the connection open either.
            if (!mayFinish || (t.assistantMessageId == null && !t.anyReply)) {
                ownTurns.dropped(t.id)
                updateInFlight()
            }
            if (release()) {
                _notices.tryEmit(message)
                buzz(Haptic.REJECT)
            }
            onFailed(message) // a share's sheet waits on this even when something else is on screen now
        }
        val destination = client.owner
        _sendingCount.update { it + 1 }
        return scope.launch {
            var resends = 0
            // Once a request may have reached the PC, it is never answered on the phone or sent under a new id.
            var sent = false
            while (true) {
                try {
                    val session = client.connected
                    if (destination == null || destination != client.owner) {
                        fail("The paired PC changed. Check the original PC before sending again.")
                        return@launch
                    }
                    val res = client.rpc(method, params, timeoutMs, session?.takeIf { it.owner == destination })
                        ?.let { WireJson.decodeFromJsonElement(ChatSendResult.serializer(), it) }
                        ?: throw IllegalStateException("Empty reply from PC")
                    if (destination != client.owner) {
                        fail("The paired PC changed. Check the original PC for the reply.")
                        return@launch
                    }
                    if (t.cancelled) return@launch // cancelTurn already told core (by request id)
                    t.conversationId = res.conversationId
                    t.userMessageId = res.userMessageId
                    t.assistantMessageId = res.assistantMessageId
                    ownTurns.accepted(t.id, res.conversationId, res.assistantMessageId, System.currentTimeMillis())
                    updateInFlight()
                    // Follow it to its chat, unless the user has moved on to another one meanwhile.
                    if (store.currentId.value == openedIn) store.setCurrent(res.conversationId)
                    onAccepted(res)
                    doneMessages[res.assistantMessageId]?.let { onReplyDone(it) }
                    return@launch
                } catch (e: Exception) {
                    if (destination != client.owner) {
                        fail("The paired PC changed. Check the original PC before sending again.")
                        return@launch
                    }
                    if (e is NotConnectedException && !sent) {
                        // Never left the phone, so nothing ran on the PC: handle it elsewhere.
                        ownTurns.dropped(t.id)
                        updateInFlight()
                        release()
                        onNotConnected()
                        return@launch
                    }
                    // A resend that couldn't go out is as unknown as a first try that went out and got no answer.
                    val unknownOutcome = e is ConnectionLostException || e is TimeoutCancellationException || e is NotConnectedException
                    if (!unknownOutcome) {
                        Log.w(TAG, method + " failed", e)
                        if (e is RpcException && OutboxRules.isResentUnfinished(e.message)) {
                            // A resend after a lost answer: the PC has the message but no reply to it. Show its copy.
                            openedIn?.takeIf { it != ChatStore.LOCAL_ID }?.let { scope.launch { store.loadThread(it) } }
                            scope.launch { store.refreshConversations() }
                            fail(OutboxRules.UNANSWERED_NOTE)
                            return@launch
                        }
                        fail(e.message ?: "Couldn't send that to your PC.")
                        return@launch
                    }
                    sent = true
                    if (!idempotent) {
                        fail("Lost the connection to your PC. It may still finish that.", mayFinish = true)
                        return@launch
                    }
                    // Sent, but we don't know if the PC took it. It may already be acting on it, so never replay it
                    // offline. Reconnect and resend the same request id: core answers with the turn it already has.
                    if (t.cancelled) return@launch
                    val back = ++resends <= 3 && withTimeoutOrNull(20_000) { client.state.first { it is ConnState.Connected } } != null
                    if (!back) {
                        fail("Lost the connection to your PC. It may still finish that.", mayFinish = true)
                        return@launch
                    }
                }
            }
        }.also { job -> job.invokeOnCompletion { _sendingCount.update { it - 1 } } }
    }

    /** The next turn said in a row, once the one before has finished and nothing is being said or heard. */
    private fun promoteNext() {
        while (turn == null && _phase.value == Phase.IDLE) {
            val next = followers.removeFirstOrNull() ?: return
            if (next.cancelled) continue
            turn = next
            if (next.wantAudio) audioTurn = next
            val m = next.finished
            if (m != null) {
                onAssistantDone(next, m, audioGone = true) // may start speaking; the loop then waits for that to end
            } else {
                _phase.value = Phase.THINKING
                armWatchdog()
            }
        }
    }

    private fun armWatchdog() {
        watchdog?.cancel()
        watchdog = scope.launch {
            delay(180_000)
            if (_phase.value == Phase.THINKING) {
                // Gave up waiting on this one: the next in line gets its turn.
                turn?.let { if (audioTurn === it) audioTurn = null }
                turn = null
                _phase.value = Phase.IDLE
                promoteNext()
            }
        }
    }

    /** A finished reply (by event, or found when a chat was reloaded after a dropout). */
    private fun onReplyDone(m: ChatMessage) {
        if (m.role != "assistant") return
        doneMessages[m.id] = m
        while (doneMessages.size > 16) doneMessages.remove(doneMessages.keys.first())
        ownDone(m)
        followers.firstOrNull { it.assistantMessageId == m.id }?.let { if (it.finished == null) it.finished = m }
        val t = turn ?: return
        if (t.assistantMessageId == m.id || (t.anyReply && t.conversationId == m.conversationId)) onAssistantDone(t, m)
    }

    /**
     * After a reconnect: reload each chat this phone is still waiting on, and finish the turns whose replies are
     * there (the PC stores a reply only once it's complete).
     */
    private suspend fun recoverReplies() {
        val session = client.connected ?: return
        val waiting = ownTurns.awaiting(System.currentTimeMillis())
        if (waiting.isEmpty()) return
        for ((chat, entries) in waiting.groupBy { it.conversationId.orEmpty() }) {
            if (client.connected !== session) return
            if (chat.isEmpty()) continue
            val messages = store.fetchThread(chat) ?: continue
            for (e in entries) {
                val m = if (e.anyReply) {
                    messages.lastOrNull { it.role == "assistant" && it.createdAt >= e.startedAt - 30_000 }
                } else {
                    messages.firstOrNull { it.id == e.assistantMessageId }
                }
                if (m != null) onReplyDone(m)
            }
        }
    }

    private fun onCoreEvent(ev: EventMsg) {
        when (ev.ev) {
            Events.MESSAGE_DONE -> {
                val m = ev.data?.let { runCatching { WireJson.decodeFromJsonElement(ChatMessage.serializer(), it) }.getOrNull() } ?: return
                onReplyDone(m)
            }
            Events.TTS_CHUNK -> {
                val c = ev.data?.let { runCatching { WireJson.decodeFromJsonElement(TtsChunk.serializer(), it) }.getOrNull() } ?: return
                val wanted = c.streamId !in bargedStreams && if (c.clientTurnId != null) {
                    c.clientTurnId == audioTurn?.id // only the active request's audio
                } else {
                    System.currentTimeMillis() <= acceptAudioUntil
                }
                if (!wanted) {
                    if (bargedStreams.size > 64) bargedStreams.clear()
                    bargedStreams += c.streamId
                    return
                }
                playingStream = c.streamId
                audioTurn?.gotAudio = true
                fallbackJob?.cancel()
                if (_phase.value != Phase.SPEAKING && _phase.value != Phase.LISTENING) {
                    _phase.value = Phase.SPEAKING
                }
                player.enqueue(c.streamId, c.seq, c.final, c.sampleRate, c.wavBase64)
            }
        }
    }

    /** [audioGone]: its streamed voice was turned away while it waited its turn, so speak it here at once. */
    private fun onAssistantDone(t: Turn, m: ChatMessage, audioGone: Boolean = false) {
        if (t.done) return
        t.done = true
        watchdog?.cancel()
        if (turn === t) turn = null
        if (t.anyReply && !t.gotAudio) acceptAudioUntil = minOf(acceptAudioUntil, System.currentTimeMillis() + 15_000)
        if (!m.error.isNullOrBlank()) {
            buzz(Haptic.REJECT)
            if (_phase.value == Phase.THINKING) _phase.value = Phase.IDLE
            return
        }
        buzz(Haptic.SUCCESS)
        val p = prefs.prefs.value
        if (t.voice) {
            addTopic(m.text, System.currentTimeMillis())
            lastAskedQuestion = FollowUp.wants(m.text)
        }
        // Asked aloud and answered with a question: the mic opens again once the answer has been said.
        followUpArmed = t.voice && p.speakReplies && FollowUp.wants(m.text)
        when {
            t.wantAudio && t.gotAudio -> Unit // already speaking; player finishes the turn
            t.wantAudio && audioGone -> {
                if (audioTurn === t) audioTurn = null
                speakLocally(m.text)
            }
            t.wantAudio -> {
                // Core didn't stream audio (yet). Give it a moment, then speak locally.
                fallbackJob?.cancel()
                fallbackJob = scope.launch {
                    delay(2_500)
                    if (!t.gotAudio) {
                        acceptAudioUntil = 0
                        if (audioTurn === t) audioTurn = null
                        speakLocally(m.text)
                    }
                }
            }
            t.voice && p.speakReplies -> speakLocally(m.text)
            else -> if (_phase.value == Phase.THINKING) _phase.value = Phase.IDLE
        }
    }

    private fun speakLocally(text: String) {
        if (text.isBlank()) {
            if (_phase.value != Phase.LISTENING) _phase.value = Phase.IDLE
            return
        }
        _phase.value = Phase.SPEAKING
        tts().speak(text) { spokenToTheEnd() }
    }

    /** Settings → "Test voice". Uses core's voice when connected and selected. */
    fun testVoice() {
        val hour = java.time.LocalTime.now().hour
        val part = if (hour in 5..11) "Good morning" else if (hour in 12..17) "Good afternoon" else "Good evening"
        sayShort("$part. This is how I'll sound.")
    }

    /** A short line in Argus's voice (core's when connected and selected, else the phone's). */
    private fun sayShort(line: String) {
        stopSpeaking()
        if (isOnline && prefs.prefs.value.replyVoice == ReplyVoice.CORE) {
            acceptAudioUntil = System.currentTimeMillis() + 30_000
            scope.launch {
                runCatching { client.rpc(Methods.VOICE_SPEAK, buildJsonObject { put("text", line) }) }
                    .onFailure { speakLocally(line) }
            }
        } else {
            speakLocally(line)
        }
    }

    // ───────────────────────────── Offline ─────────────────────────────

    /**
     * Answered on the phone. The exchange goes in the chat it was asked in (the open chat stays open), or the
     * phone's own thread when no chat is open. The PC never sees it.
     */
    /** [report]: an alarm or timer set with the PC connected: tell the PC now, not at the next connect. */
    private fun submitOffline(text: String, voice: Boolean, target: String = OfflineRouting.target(store.currentId.value), report: Boolean = false) {
        val now = System.currentTimeMillis()
        val source = if (voice) Sources.PHONE_VOICE else Sources.PHONE_TEXT
        val asked = ChatMessage(localId(), target, "user", text, now, source = source)
        store.addLocal(asked)
        store.setCurrent(target)
        _phase.value = Phase.THINKING
        val pairing = client.state.value
        val destination = client.owner
        val pcName = desktopName(pairing)
        _sendingCount.update { it + 1 }
        scope.launch {
            val r = try {
                runCatching { offline.handle(text, pcName, paired = pairing !is ConnState.Unpaired, name = assistantName()) }
            } finally {
                _sendingCount.update { it - 1 }
            }
            if (client.owner != destination) return@launch
            val answer = r.getOrElse { OfflineResponse.Reply("Something went wrong on the phone: ${it.message}", ok = false) }
            if (report) launch(Dispatchers.IO) { runCatching { PhoneAlarms.sync(app) } }
            when (answer) {
                is OfflineResponse.Reply -> {
                    val replyId = replyLocal(answer.text, answer.ok, voice, target)
                    // Something only the PC can do: offer to send it when the PC is back (only if the user asks).
                    if (answer.holdable && destination != null && destination == client.owner) {
                        _holdOffers.update { it + (replyId to HoldOffer(asked.id, text, target, source, now, destination)) }
                    }
                }
                is OfflineResponse.Confirm -> {
                    _phase.value = Phase.IDLE
                    buzz(Haptic.TICK)
                    _localConfirm.value = LocalConfirm(UUID.randomUUID().toString(), answer.title, answer.detail, answer.risk, answer.approveLabel, voice, answer.run, target)
                }
            }
        }
    }

    private fun localId() = OfflineRouting.LOCAL_PREFIX + UUID.randomUUID().toString()

    /** The assistant's name: the PC's setting, or the one remembered from it while the PC is out of reach. */
    private fun assistantName(): String? = store.settings.value?.persona?.name?.ifBlank { null } ?: prefs.prefs.value.assistantName

    private fun replyLocal(text: String, ok: Boolean, voice: Boolean, target: String): String {
        val now = System.currentTimeMillis()
        val m = ChatMessage(localId(), target, "assistant", text, now, error = null)
        store.addLocal(m)
        // Asked from a notification while no Argus screen was up: the answer goes back there.
        _ownReplies.tryEmit(m to OwnTurns.Entry(m.id, now, target))
        buzz(if (ok) Haptic.SUCCESS else Haptic.REJECT)
        if (voice && prefs.prefs.value.speakReplies) speakLocally(text) else _phase.value = Phase.IDLE
        return m.id
    }

    fun resolveLocalConfirm(approved: Boolean) {
        val c = _localConfirm.value ?: return
        _localConfirm.value = null
        if (!approved) {
            replyLocal("Cancelled.", ok = true, voice = false, target = c.conversationId)
            return
        }
        _phase.value = Phase.THINKING
        scope.launch {
            val outcome = runCatching { c.run() }.getOrElse { ToolOutcome(false, it.message ?: "That failed.") }
            replyLocal(outcome.text, outcome.ok, c.voice, c.conversationId)
        }
    }

    // ───────────────────────────── This phone's turns ─────────────────────────────

    private fun trackOwn(t: Turn, text: String) {
        ownTurns.started(t.id, System.currentTimeMillis(), text)
        updateInFlight()
    }

    private fun ownDone(m: ChatMessage) {
        val e = ownTurns.finished(m, System.currentTimeMillis()) ?: return
        updateInFlight()
        _ownReplies.tryEmit(m to e)
    }

    private fun updateInFlight() {
        val busy = !ownTurns.isEmpty(System.currentTimeMillis())
        _turnsInFlight.value = busy
        inFlightCheck?.cancel()
        // Old entries age out without an event; look again then so the connection isn't held for nothing.
        if (busy) {
            inFlightCheck = scope.launch {
                delay(OwnTurns.MAX_AGE_MS + 1_000)
                updateInFlight()
            }
        }
    }

    // ───────────────────────────── Outbox ─────────────────────────────

    /** "Send when PC is back" on an offline answer: holds the question it answered. */
    fun holdForPc(replyId: String) {
        val o = _holdOffers.value[replyId] ?: return
        _holdOffers.update { it - replyId }
        if (o.owner != client.owner) return
        outbox.hold(
            HeldMessage(
                id = UUID.randomUUID().toString().replace("-", ""),
                localMessageId = o.userMessageId,
                threadId = o.threadId,
                conversationId = o.threadId.takeIf { it != ChatStore.LOCAL_ID },
                text = o.text,
                source = o.source,
                createdAt = o.askedAt,
                owner = o.owner,
                locked = lockedNow(),
            ),
        )
        buzz(Haptic.TICK)
        if (isOnline) flushOutbox()
    }

    /** A share made while the PC was out of reach: held in [chat] (else the phone's own thread) until it's back. */
    fun holdShare(text: String, files: List<AttachmentUpload>, chat: String? = null) {
        val destination = client.owner ?: return notice("Pair with your PC before holding files.")
        val pcChat = chat?.takeIf { it != ChatStore.LOCAL_ID }
        val m = HeldMessage(
            id = UUID.randomUUID().toString().replace("-", ""),
            localMessageId = localId(),
            threadId = pcChat ?: ChatStore.LOCAL_ID,
            conversationId = pcChat,
            text = text,
            source = Sources.PHONE_SHARE,
            createdAt = System.currentTimeMillis(),
            fileNames = files.map { it.name },
            owner = destination,
        )
        outbox.hold(m, files)
        store.addLocal(bubble(m))
        if (isOnline) flushOutbox()
    }

    fun cancelHeld(id: String) {
        outbox.cancel(id)
    }

    /**
     * Send on a message restored from a backup on the PC (chat.queueRelease). [done] runs when the PC has answered,
     * either way; a refusal shows the PC's own words.
     */
    fun releaseQueued(conversationId: String, id: String, done: () -> Unit = {}) {
        // Sending a held message is a new turn on the PC, and the PC can't tell a locked phone here: over the lock
        // screen it waits for the unlock, like Approve on a card.
        val gate = lockGate?.takeIf { it.locked() }
        if (gate != null) {
            done()
            gate.unlockThen { releaseQueued(conversationId, id) }
            return
        }
        scope.launch {
            try {
                store.releaseQueued(conversationId, id)
            } catch (e: Exception) {
                _notices.tryEmit(RestoredQueue.sendFailed(e))
            } finally {
                done()
            }
        }
    }

    /**
     * Takes a message out of a chat's waiting list (it is never sent); a turn of this phone's waiting on it ends.
     * [failed] runs when the PC didn't take it out (the message is back in the list).
     */
    fun removeQueued(conversationId: String, id: String, failed: () -> Unit = {}) {
        scope.launch {
            try {
                store.removeQueued(conversationId, id)
            } catch (e: Exception) {
                _notices.tryEmit(if (e is RpcException) "Couldn't remove it: ${e.message}" else "Couldn't reach your PC to remove it.")
                failed()
                return@launch
            }
            val mine = (listOfNotNull(turn) + followers).filter { it.conversationId == conversationId && it.userMessageId == id }
            for (t in mine) {
                t.cancelled = true
                ownTurns.dropped(t.id)
                followers.remove(t)
                if (turn === t) {
                    turn = null
                    if (audioTurn === t) audioTurn = null
                    watchdog?.cancel()
                    if (_phase.value == Phase.THINKING) _phase.value = Phase.IDLE
                    promoteNext()
                }
            }
            updateInFlight()
        }
    }

    /** Sends what the user held, in order (on reconnect, and when something is held while connected). */
    fun flushOutbox() {
        if (outbox.state.value.items.none { it.state == HeldState.HELD && it.belongsTo(client.owner) }) return
        scope.launch {
            outbox.flush(
                heldSender ?: ::sendHeld,
                onUnanswered = { m -> if (m.belongsTo(client.owner)) showUnanswered(m) },
            ) { m, r ->
                // In a PC chat the PC's copy of the message takes the held bubble's place.
                if (m.threadId == r.conversationId) store.removeLocal(m.threadId, m.localMessageId)
            }
        }
    }

    /**
     * The PC already had a held message (an earlier try got through) but no reply to it. In a PC chat the PC's copy
     * takes the held bubble's place and the chat is fetched again, with one line saying so; in the phone's own thread
     * (it was to start a new chat) the bubble stays with that line under it, and the chat list is fetched again.
     */
    private fun showUnanswered(m: HeldMessage) {
        val chat = m.conversationId
        if (chat != null && m.threadId == chat) {
            outbox.cancel(m.id)
            store.removeLocal(m.threadId, m.localMessageId)
            scope.launch { store.loadThread(chat) }
            _notices.tryEmit(OutboxRules.UNANSWERED_NOTE)
        } else {
            scope.launch { store.refreshConversations() }
        }
    }

    /**
     * "Send again" on a held message that wasn't sent: held again under a new request id (the PC refuses the old one
     * for two days) and sent when the PC is there.
     */
    fun sendHeldAgain(id: String) {
        if (!outbox.sendAgain(id, UUID.randomUUID().toString().replace("-", ""))) return
        if (isOnline) flushOutbox()
    }

    private suspend fun sendHeld(m: HeldMessage, files: List<AttachmentUpload>): SendOutcome {
        val session = client.connected?.takeIf { m.belongsTo(it.owner) } ?: return SendOutcome.Unreachable
        // Held over the lock screen, or the phone is locked now: the PC answers it as a locked phone's ask. A PC that
        // can't enforce that gets it only once the phone is unlocked (it stays held until then).
        val locked = m.locked || lockedNow()
        if (lockedNow() && !session.lockedTurns) return SendOutcome.Unreachable
        val p = prefs.prefs.value
        val params = buildJsonObject {
            m.conversationId?.let { put("conversationId", it) }
            put("text", m.text)
            put("source", m.source)
            if (m.conversationId == null) {
                p.provider?.let { put("provider", it) }
                p.model?.let { put("model", it) }
            }
            put("wantAudio", false)
            // The same request id every time: if an earlier try got through, the PC answers with that turn.
            put("clientTurnId", m.id)
            if (locked) put("locked", true)
            if (files.isNotEmpty()) put("files", WireJson.encodeToJsonElement(ListSerializer(AttachmentUpload.serializer()), files))
        }
        ownTurns.started(m.id, System.currentTimeMillis(), m.text, fromOutbox = true)
        updateInFlight()
        return try {
            val res = client.rpc(Methods.CHAT_SEND, params, if (files.isEmpty()) 20_000 else 90_000, session)
                ?.let { WireJson.decodeFromJsonElement(ChatSendResult.serializer(), it) }
                ?: throw IllegalStateException("Empty reply from PC")
            if (!m.belongsTo(client.owner)) return SendOutcome.Accepted(res.conversationId, res.assistantMessageId)
            ownTurns.accepted(m.id, res.conversationId, res.assistantMessageId, System.currentTimeMillis())
            doneMessages[res.assistantMessageId]?.let { ownDone(it) }
            SendOutcome.Accepted(res.conversationId, res.assistantMessageId)
        } catch (e: RpcException) {
            ownTurns.dropped(m.id)
            // An earlier try got through but Argus never answered it: it's on the PC, so it isn't "not sent".
            if (OutboxRules.isResentUnfinished(e.message)) SendOutcome.Unanswered else SendOutcome.Refused(e.message ?: "Your PC refused it.")
        } catch (e: Exception) {
            ownTurns.dropped(m.id)
            Log.i(TAG, "held message not sent yet: ${e.message}")
            SendOutcome.Unreachable
        } finally {
            updateInFlight()
        }
    }

    /** The question bubble for a held message (shown in its thread until it's sent). */
    private fun bubble(m: HeldMessage) = ChatMessage(
        m.localMessageId, m.threadId, "user", m.text, m.createdAt, source = m.source,
        attachments = m.fileNames.takeIf { it.isNotEmpty() }?.map { Attachment(name = it, kind = "document") },
    )

    /** The phone's own messages don't survive a restart: put back the held ones so they can be seen and cancelled. */
    private fun restoreHeld() {
        outbox.expire()
        for (m in outbox.state.value.items) {
            if (!m.belongsTo(client.owner)) continue
            if (store.threads.value[m.threadId].orEmpty().none { it.id == m.localMessageId }) store.addLocal(bubble(m))
        }
        scope.launch {
            while (true) {
                val next = OutboxRules.nextChange(outbox.state.value) ?: Long.MAX_VALUE
                delay((next - System.currentTimeMillis()).coerceIn(60_000L, 3_600_000L))
                outbox.expire()
            }
        }
    }

    private companion object {
        const val TAG = "Assistant"
        /** Said when a locked phone's ask can't go to the PC (an older PC that doesn't enforce the locked rule). */
        const val UNLOCK_FOR_THAT = "Unlock your phone for that."
        /** Silence after a follow-up question: the mic just closes. */
        val SILENT_FOLLOW_UP_ERRORS = setOf(
            android.speech.SpeechRecognizer.ERROR_NO_MATCH,
            android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT,
            android.speech.SpeechRecognizer.ERROR_CLIENT,
        )
    }
}
