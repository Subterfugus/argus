package dev.jarvis.app.update

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import dev.jarvis.app.data.AppPrefs
import dev.jarvis.app.graph
import dev.jarvis.app.net.ConnState
import dev.jarvis.app.net.CoreClient
import dev.jarvis.app.net.DeviceUpdate
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.UpdateCheckResult
import dev.jarvis.app.net.WireJson
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Updates this app from the paired main PC (no GitHub): asks "update.check" on every connect and
 * every 6 hours while connected, and on the user's tap downloads the APK over the pinned
 * connection, checks its size and SHA-256, and hands it to the system installer.
 */
class AppUpdater(
    private val app: Context,
    private val client: CoreClient,
    private val prefs: AppPrefs,
    private val installedVersion: String,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val offer = MutableStateFlow<UpdateOffer?>(null)

    /** The home card's update, or null when there is nothing to show. */
    val card: StateFlow<UpdateOffer?> = combine(offer, prefs.prefs) { o, p ->
        UpdateLogic.visible(o, installedVersion, p.dismissedUpdate)
    }.stateIn(scope, SharingStarted.Eagerly, null)

    private var job: Job? = null

    /** The system confirmation dialog was launched and hasn't answered yet. */
    @Volatile
    private var awaitingConfirm = false

    private val apk get() = File(app.cacheDir, APK_NAME)

    init {
        // Left over from a download the process didn't survive.
        runCatching { apk.delete() }
        scope.launch {
            client.state.map { it is ConnState.Connected }.distinctUntilChanged().collectLatest { connected ->
                if (!connected) return@collectLatest
                while (true) {
                    check()
                    delay(UpdateLogic.CHECK_INTERVAL_MS)
                }
            }
        }
    }

    /** "Not now": hide the card until the PC offers a newer version. */
    fun dismiss() {
        val version = offer.value?.update?.version ?: return
        if (offer.value?.phase?.busy == true) return
        prefs.update { it.copy(dismissedUpdate = version) }
    }

    /** The user tapped Update / Try again. [context] is the activity, used to open Settings. */
    fun start(context: Context) {
        val current = offer.value ?: return
        if (current.phase.busy || job?.isActive == true) return
        if (!app.packageManager.canRequestPackageInstalls()) {
            setPhase(UpdatePhase.NeedsPermission)
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}"))
            if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(intent) }
            return
        }
        setPhase(UpdatePhase.Downloading(0))
        job = scope.launch { downloadAndInstall(current.update) }
    }

    /** Argus came back to the foreground. */
    fun onForeground() {
        val o = offer.value ?: return
        when {
            // The confirmation was left without an answer (or couldn't be shown from the background): let the user start over.
            o.phase == UpdatePhase.Installing && awaitingConfirm -> {
                awaitingConfirm = false
                setPhase(UpdatePhase.Ready)
            }
            o.phase == UpdatePhase.NeedsPermission && app.packageManager.canRequestPackageInstalls() -> setPhase(UpdatePhase.Ready)
        }
    }

    // ───────────────────────────── Check ─────────────────────────────

    /** update.check; a failure (older PC, dropped connection) is a failed Result, never thrown. */
    private suspend fun fetch(): Result<DeviceUpdate?> = try {
        val res = client.rpc(Methods.UPDATE_CHECK, buildJsonObject { put("platform", "android") }, timeoutMs = 15_000)
        val update = if (res == null || res is JsonNull) null else WireJson.decodeFromJsonElement(UpdateCheckResult.serializer(), res).update
        Result.success(update?.takeIf { it.platform == "android" })
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Result.failure(e)
    }

    private suspend fun check() {
        val fresh = fetch().getOrElse { return }
        offer.update { UpdateLogic.onCheck(it, fresh) }
    }

    // ───────────────────────────── Download ─────────────────────────────

    private enum class Download { OK, EXPIRED, FAILED, MISMATCH }

    private suspend fun downloadAndInstall(initial: DeviceUpdate) {
        val file = apk
        var u = initial
        try {
            // A fresh ticket: the one from the last check may be hours old.
            val fresh = fetch()
            if (fresh.isSuccess && fresh.getOrNull() == null) {
                offer.value = null // the PC no longer has anything newer
                return
            }
            fresh.getOrNull()?.let { f -> u = f; offer.update { it?.copy(update = f) } }

            var result = download(u, file)
            if (result == Download.EXPIRED) {
                fetch().getOrNull()?.let { f ->
                    u = f
                    offer.update { it?.copy(update = f) }
                    result = download(u, file)
                }
            }
            when (result) {
                Download.OK -> Unit
                Download.MISMATCH -> return setPhase(UpdatePhase.Failed(UpdateLogic.mismatchError(u.from)))
                Download.EXPIRED, Download.FAILED -> return setPhase(UpdatePhase.Failed(UpdateLogic.downloadError(u.from)))
            }

            setPhase(UpdatePhase.Installing)
            try {
                install(file)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Install failed", e)
                setPhase(UpdatePhase.Failed(UpdateLogic.installError(PackageInstaller.STATUS_FAILURE, e.message)))
            }
        } catch (e: CancellationException) {
            setPhase(UpdatePhase.Ready)
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Download failed", e)
            setPhase(UpdatePhase.Failed(UpdateLogic.downloadError(u.from)))
        } finally {
            // Once committed, the installer has its own copy.
            runCatching { file.delete() }
        }
    }

    private suspend fun download(u: DeviceUpdate, file: File): Download {
        val response = try {
            client.httpGet(u.path)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.i(TAG, "Update download unreachable: ${e.message}")
            return Download.FAILED
        }
        response.use { res ->
            if (UpdateLogic.ticketExpired(res.code)) return Download.EXPIRED
            if (!res.isSuccessful) return Download.FAILED
            val body = res.body
            val declared = body.contentLength()
            if (declared >= 0 && declared != u.size) return Download.MISMATCH
            val md = MessageDigest.getInstance("SHA-256")
            var read = 0L
            var shown = 0
            file.outputStream().use { out ->
                body.byteStream().use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buf)
                        if (n < 0) break
                        read += n
                        if (read > u.size) return Download.MISMATCH
                        md.update(buf, 0, n)
                        out.write(buf, 0, n)
                        val pct = UpdateLogic.percent(read, u.size)
                        if (pct != shown) {
                            shown = pct
                            setPhase(UpdatePhase.Downloading(pct))
                        }
                    }
                }
            }
            return when (UpdateLogic.verify(read, UpdateLogic.hex(md.digest()), u)) {
                Verify.OK -> Download.OK
                Verify.WRONG_SIZE, Verify.WRONG_HASH -> Download.MISMATCH
            }
        }
    }

    // ───────────────────────────── Install ─────────────────────────────

    private fun install(file: File) {
        val installer = app.packageManager.packageInstaller
        // Sessions left by an earlier attempt (e.g. a confirmation that was never answered).
        installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(app.packageName)
            setSize(file.length())
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("jarvis.apk", 0, file.length()).use { out ->
                    file.inputStream().use { it.copyTo(out, 64 * 1024) }
                    session.fsync(out)
                }
                val intent = Intent(app, UpdateInstallReceiver::class.java).setAction(ACTION_INSTALL_STATUS)
                // Mutable: the installer fills in the status extras.
                val pending = PendingIntent.getBroadcast(app, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
                session.commit(pending.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            throw e
        }
    }

    /** The installer's answer, from [UpdateInstallReceiver]. */
    fun onInstallStatus(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirm == null) {
                    setPhase(UpdatePhase.Failed(UpdateLogic.installError(PackageInstaller.STATUS_FAILURE, null)))
                    return
                }
                setPhase(UpdatePhase.Installing)
                awaitingConfirm = true
                runCatching { context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.onFailure {
                    awaitingConfirm = false
                    setPhase(UpdatePhase.Failed(UpdateLogic.installError(PackageInstaller.STATUS_FAILURE, null)))
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                awaitingConfirm = false
                offer.value = null
            }
            else -> {
                awaitingConfirm = false
                Log.i(TAG, "Install status $status: $message")
                setPhase(UpdatePhase.Failed(UpdateLogic.installError(status, message)))
            }
        }
    }

    private fun setPhase(phase: UpdatePhase) {
        offer.update { it?.copy(phase = phase) }
    }

    companion object {
        private const val TAG = "AppUpdater"
        private const val APK_NAME = "jarvis-update.apk"
        const val ACTION_INSTALL_STATUS = "dev.jarvis.app.action.UPDATE_INSTALL_STATUS"
    }
}

/** Receives the PackageInstaller session result. */
class UpdateInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == AppUpdater.ACTION_INSTALL_STATUS) context.graph.updater.onInstallStatus(context, intent)
    }
}
