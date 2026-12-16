package dev.jarvis.app.guide

import android.util.Log
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.Guide
import dev.jarvis.app.net.GuideAnswer
import dev.jarvis.app.net.GuideChapter
import dev.jarvis.app.net.GuideDoc
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.WireJson
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The last guide the PC sent, kept on the phone so it reads offline. In noBackupFilesDir (never in a backup or a
 * device transfer), like the chat cache; only for the PC it came from ([owner], the pairing's certificate
 * fingerprint), and removed on unpair.
 */
class GuideCache(dir: File, private val owner: () -> String?) {
    private val file = File(dir, FILE)

    @Serializable
    data class Saved(val v: Int = VERSION, val owner: String = "", val savedAt: Long = 0, val guide: GuideDoc = GuideDoc())

    fun load(): Saved? {
        val who = owner() ?: return null
        if (!file.isFile) return null
        return runCatching { WireJson.decodeFromString(Saved.serializer(), file.readText()) }
            .onFailure { Log.w(TAG, "Saved guide unreadable; dropping it", it) }
            .getOrNull()
            ?.takeIf { it.v == VERSION && it.owner == who && it.guide.chapters.isNotEmpty() }
    }

    fun save(guide: GuideDoc, now: Long) {
        val who = owner() ?: return clear()
        runCatching {
            val tmp = File(file.parentFile, "$FILE.tmp")
            tmp.writeText(WireJson.encodeToString(Saved.serializer(), Saved(owner = who, savedAt = now, guide = guide)))
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        }.onFailure { Log.w(TAG, "Couldn't save the guide", it) }
    }

    fun clear() {
        file.delete()
    }

    companion object {
        const val VERSION = 1
        const val FILE = "guide-cache.json"
        private const val TAG = "GuideCache"
    }
}

/** What the Guide screen shows. */
data class GuideState(
    val chapters: List<GuideChapter> = emptyList(),
    val rev: String = "",
    /** When the copy shown was saved on the phone (0: nothing saved). */
    val savedAt: Long = 0,
    /** The PC has answered this session (what's shown is current). */
    val fromPc: Boolean = false,
    val loading: Boolean = false,
    /** The PC's Argus is older than the guide. */
    val tooOld: Boolean = false,
    /** The last ask failed (not "too old", not offline). */
    val failed: Boolean = false,
)

/** The guide: the saved copy at once, then the PC's when it has a newer one. */
class GuideStore(private val client: CoreClient, private val cache: GuideCache, private val scope: CoroutineScope) {
    private val _state = MutableStateFlow(GuideState())
    val state: StateFlow<GuideState> = _state.asStateFlow()
    private val lock = Mutex()
    private var restored = false

    init {
        // Unpaired or revoked: the guide belongs to a PC this phone no longer has.
        scope.launch {
            client.state.collect { st ->
                if (st == ConnState.Unpaired || st is ConnState.Rejected) {
                    withContext(Dispatchers.IO) { cache.clear() }
                    _state.value = GuideState()
                    restored = false
                }
            }
        }
    }

    /** The saved copy, read once (off the main thread). */
    suspend fun restore() = lock.withLock {
        if (restored) return@withLock
        restored = true
        if (_state.value.fromPc) return@withLock
        val saved = withContext(Dispatchers.IO) { cache.load() } ?: return@withLock
        _state.update { if (it.fromPc) it else it.copy(chapters = saved.guide.chapters, rev = saved.guide.rev, savedAt = saved.savedAt) }
    }

    /** Asks the PC with the rev on show; a new guide replaces it, "unchanged" keeps it. */
    suspend fun refresh() {
        restore()
        if (client.state.value !is ConnState.Connected) return
        val have = _state.value
        _state.update { it.copy(loading = true) }
        try {
            val params = buildJsonObject { if (have.chapters.isNotEmpty() && have.rev.isNotBlank()) put("rev", have.rev) }
            when (val a = Guide.parseAnswer(client.rpc(Methods.GUIDE_GET, params, 30_000))) {
                is GuideAnswer.Full -> {
                    val now = System.currentTimeMillis()
                    _state.value = GuideState(chapters = a.guide.chapters, rev = a.guide.rev, savedAt = now, fromPc = true)
                    if (a.guide.chapters.isNotEmpty()) withContext(Dispatchers.IO) { cache.save(a.guide, now) }
                    else withContext(Dispatchers.IO) { cache.clear() }
                }
                is GuideAnswer.Unchanged -> _state.update { it.copy(fromPc = true, loading = false, tooOld = false, failed = false) }
                null -> _state.update { it.copy(loading = false, failed = true) }
            }
        } catch (e: CancellationException) {
            _state.update { it.copy(loading = false) }
            throw e
        } catch (e: Exception) {
            _state.update {
                when {
                    Guide.isUnknownMethod(e) -> it.copy(loading = false, tooOld = true, failed = false)
                    client.state.value !is ConnState.Connected -> it.copy(loading = false)
                    else -> it.copy(loading = false, failed = true)
                }
            }
        }
    }

}
