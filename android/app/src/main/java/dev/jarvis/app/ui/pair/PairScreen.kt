package dev.jarvis.app.ui.pair

import dev.jarvis.app.ui.chat.PageEdge
import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.util.Log
import android.util.Size
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import dev.jarvis.app.data.Pairing
import dev.jarvis.app.graph
import dev.jarvis.app.net.PairingException
import dev.jarvis.app.net.PinnedTrustManager
import dev.jarvis.app.net.PairingPayload
import dev.jarvis.app.net.REMOTE_PORT
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.ui.chat.Page
import dev.jarvis.app.ui.chat.PageHead
import androidx.compose.foundation.layout.heightIn
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.Mono
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import dev.jarvis.app.ui.theme.sceneBackdrop
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.delay
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch

private sealed interface PairStatus {
    data object Idle : PairStatus
    data class Working(val host: String) : PairStatus
    data class Success(val name: String) : PairStatus
    data class Failed(val message: String) : PairStatus
    /** Manual pairing: the user must confirm the PC's certificate fingerprint before the code is sent. */
    data class Verify(val fp: String, val answer: CompletableDeferred<Boolean>) : PairStatus
}

fun parsePairingPayload(raw: String?): PairingPayload? {
    if (raw.isNullOrBlank()) return null
    val p = runCatching { WireJson.decodeFromString(PairingPayload.serializer(), raw.trim()) }.getOrNull() ?: return null
    if (p.v != 1 || p.hosts.isEmpty() || p.fp.isBlank() || p.code.isBlank()) return null
    return p
}

@Composable
fun PairScreen(startManual: Boolean, onBack: () -> Unit, onDone: () -> Unit) {
    val ctx = LocalContext.current
    val g = ctx.graph
    val scope = rememberCoroutineScope()
    var manual by rememberSaveable { mutableStateOf(startManual) }
    var status by remember { mutableStateOf<PairStatus>(PairStatus.Idle) }
    var camGranted by remember { mutableStateOf(ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) }
    val camLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { camGranted = it }
    LaunchedEffect(manual) { if (!manual && !camGranted) camLauncher.launch(Manifest.permission.CAMERA) }

    fun pair(hosts: List<String>, port: Int, fp: String?, code: String, fallbackName: String) {
        if (status is PairStatus.Working || status is PairStatus.Verify) return
        status = PairStatus.Working(hosts.firstOrNull().orEmpty())
        scope.launch {
            try {
                var trying = hosts.firstOrNull().orEmpty()
                val r = g.client.pair(
                    hosts, port, fp, code,
                    onTrying = { h -> trying = h; status = PairStatus.Working(h) },
                    verifyFp = { seen ->
                        val answer = CompletableDeferred<Boolean>()
                        status = PairStatus.Verify(seen, answer)
                        answer.await().also { ok -> if (ok) status = PairStatus.Working(trying) }
                    },
                )
                val name = r.desktopName.ifBlank { fallbackName.ifBlank { "Your PC" } }
                g.secure.savePairing(Pairing(name, hosts, port, r.fp, r.token, System.currentTimeMillis(), lastHost = r.host))
                status = PairStatus.Success(name)
                delay(1_200)
                onDone()
            } catch (e: PairingException) {
                status = PairStatus.Failed(e.message ?: "Pairing failed")
            } catch (e: Exception) {
                Log.w("Pair", "pairing failed", e)
                status = PairStatus.Failed(e.message ?: "Pairing failed")
            }
        }
    }

    Page(Modifier.navigationBarsPadding().imePadding()) {
        PageHead("Pair with your PC", onBack)
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = PageEdge),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Spacer(Modifier.height(12.dp))
            AnimatedContent(manual, transitionSpec = { fadeIn(J.med()) togetherWith fadeOut(J.fast()) }, label = "mode") { isManual ->
                if (isManual) {
                    ManualForm(status) { host, port, code, fp -> pair(listOf(host), port, fp, code, host) }
                } else {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Box(
                            Modifier.fillMaxWidth().aspectRatio(1f).clip(J.r6).border(1.dp, J.hairlineStrong, J.r6),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (camGranted) {
                                QrScanner(active = status is PairStatus.Idle || status is PairStatus.Failed) { payload ->
                                    pair(payload.hosts, payload.port, payload.fp, payload.code, payload.name)
                                }
                                Viewfinder()
                            } else {
                                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(24.dp)) {
                                    Icon(JIcons.Scan, null, tint = J.textDim, modifier = Modifier.size(32.dp))
                                    Spacer(Modifier.height(12.dp))
                                    Text("Camera access lets Argus read the pairing code.", style = JType.small, textAlign = TextAlign.Center)
                                    Spacer(Modifier.height(16.dp))
                                    SecondaryButton("Allow camera", { camLauncher.launch(Manifest.permission.CAMERA) })
                                }
                            }
                            StatusOverlay(status)
                        }
                        Spacer(Modifier.height(22.dp))
                        Text(
                            "On your PC, open Argus › Devices › Pair phone, then point the camera at the code.",
                            style = JType.small, textAlign = TextAlign.Center,
                        )
                        (status as? PairStatus.Failed)?.let {
                            Spacer(Modifier.height(12.dp))
                            Text(it.message, style = JType.small.copy(color = J.danger), textAlign = TextAlign.Center)
                        }
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
            ToggleLink(if (manual) "Scan a QR code instead" else "Enter code manually") {
                status = PairStatus.Idle
                manual = !manual
            }
            Spacer(Modifier.height(32.dp))
        }
    }
}

@Composable
private fun ToggleLink(text: String, onClick: () -> Unit) {
    SecondaryButton(text, onClick, Modifier.fillMaxWidth())
}

@Composable
private fun StatusOverlay(status: PairStatus) {
    if (status is PairStatus.Idle || status is PairStatus.Failed) return
    Box(Modifier.fillMaxSize().background(J.bg.copy(alpha = 0.82f)), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            when (status) {
                is PairStatus.Working -> {
                    CircularProgressIndicator(Modifier.size(28.dp), color = J.accent, strokeWidth = 1.8.dp)
                    Spacer(Modifier.height(16.dp))
                    Text("Connecting", style = JType.heading)
                    Text(status.host, style = JType.mono)
                }
                is PairStatus.Success -> {
                    Icon(JIcons.Check, null, tint = J.success, modifier = Modifier.size(30.dp))
                    Spacer(Modifier.height(16.dp))
                    Text("Paired with ${status.name}", style = JType.heading)
                }
                else -> Unit
            }
        }
    }
}

/** Corner brackets and a slow scan line over the camera preview. */
@Composable
private fun Viewfinder() {
    val t = rememberInfiniteTransition(label = "scan")
    val y by t.animateFloat(0.18f, 0.82f, infiniteRepeatable(tween(2200, easing = J.ease), RepeatMode.Reverse), label = "y")
    Canvas(Modifier.fillMaxSize()) {
        val inset = size.minDimension * 0.16f
        val len = size.minDimension * 0.09f
        val w = 3.dp.toPx()
        val c = J.accent
        val l = inset
        val r = size.width - inset
        val top = inset
        val b = size.height - inset
        listOf(
            Offset(l, top) to Offset(l + len, top), Offset(l, top) to Offset(l, top + len),
            Offset(r, top) to Offset(r - len, top), Offset(r, top) to Offset(r, top + len),
            Offset(l, b) to Offset(l + len, b), Offset(l, b) to Offset(l, b - len),
            Offset(r, b) to Offset(r - len, b), Offset(r, b) to Offset(r, b - len),
        ).forEach { (a, z) -> drawLine(c, a, z, strokeWidth = w, cap = StrokeCap.Round) }
        val yy = size.height * y
        drawLine(c.copy(alpha = 0.35f), Offset(l + len, yy), Offset(r - len, yy), strokeWidth = 1.dp.toPx())
    }
}

@SuppressLint("UnsafeOptInUsageError")
@Composable
private fun QrScanner(active: Boolean, onPayload: (PairingPayload) -> Unit) {
    val ctx = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val activeState = remember { AtomicBoolean(active) }
    activeState.set(active)
    val latest = remember { mutableStateOf(onPayload) }
    latest.value = onPayload
    val previewView = remember { PreviewView(ctx).apply { scaleType = PreviewView.ScaleType.FILL_CENTER } }
    val executor = remember { Executors.newSingleThreadExecutor() }
    val scanner = remember {
        BarcodeScanning.getClient(BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build())
    }

    DisposableEffect(owner) {
        val future = ProcessCameraProvider.getInstance(ctx)
        var provider: ProcessCameraProvider? = null
        future.addListener({
            val p = runCatching { future.get() }.getOrNull() ?: return@addListener
            provider = p
            val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
            val analysis = ImageAnalysis.Builder()
                .setResolutionSelector(
                    ResolutionSelector.Builder()
                        .setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
                        .build(),
                )
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
            analysis.setAnalyzer(executor) { proxy ->
                val media = proxy.image
                if (media == null || !activeState.get()) {
                    proxy.close()
                    return@setAnalyzer
                }
                val img = InputImage.fromMediaImage(media, proxy.imageInfo.rotationDegrees)
                scanner.process(img)
                    .addOnSuccessListener { codes ->
                        val payload = codes.firstNotNullOfOrNull { parsePairingPayload(it.rawValue) }
                        if (payload != null && activeState.compareAndSet(true, false)) {
                            ContextCompat.getMainExecutor(ctx).execute { latest.value(payload) }
                        }
                    }
                    .addOnCompleteListener { proxy.close() }
            }
            runCatching {
                p.unbindAll()
                p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
            }.onFailure { Log.w("QrScanner", "bind failed", it) }
        }, ContextCompat.getMainExecutor(ctx))
        onDispose {
            provider?.unbindAll()
            executor.shutdown()
            scanner.close()
        }
    }
    AndroidView({ previewView }, Modifier.fillMaxSize())
}

@Composable
private fun ManualForm(status: PairStatus, onPair: (host: String, port: Int, code: String, fp: String?) -> Unit) {
    var host by rememberSaveable { mutableStateOf("") }
    var code by rememberSaveable { mutableStateOf("") }
    var port by rememberSaveable { mutableStateOf(REMOTE_PORT.toString()) }
    var fp by rememberSaveable { mutableStateOf("") }
    var advanced by rememberSaveable { mutableStateOf(false) }
    val working = status is PairStatus.Working

    fun submit() {
        var h = host.trim()
        var p = port.toIntOrNull() ?: REMOTE_PORT
        // Accept "host:port" (but not bare IPv6).
        if (h.count { it == ':' } == 1) {
            h.substringAfter(':').toIntOrNull()?.let { p = it }
            h = h.substringBefore(':')
        }
        if (h.isNotEmpty() && code.isNotBlank()) onPair(h, p, code.trim(), fp.trim().ifBlank { null })
    }

    Column(Modifier.fillMaxWidth()) {
        Text("Enter the address and code shown on your PC.", style = JType.small)
        Spacer(Modifier.height(20.dp))
        Field("PC address", host, { host = it }, "100.101.102.103 or my-pc", KeyboardType.Uri)
        Spacer(Modifier.height(14.dp))
        Field(
            "Pairing code", code, { code = it.uppercase().filter { c -> c.isLetterOrDigit() }.take(12) }, "ABC123",
            KeyboardType.Ascii, mono = true, caps = true, last = true,
        )
        Spacer(Modifier.height(14.dp))
        SecondaryButton(if (advanced) "Fewer options" else "More options", { advanced = !advanced })
        if (advanced) {
            Spacer(Modifier.height(10.dp))
            Field("Port", port, { port = it.filter(Char::isDigit).take(5) }, "7718", KeyboardType.Number, mono = true)
            Spacer(Modifier.height(14.dp))
            Field("Certificate fingerprint (optional)", fp, { fp = it }, "sha-256 hex", KeyboardType.Ascii, mono = true, last = true)
            Spacer(Modifier.height(6.dp))
            Text("Without a fingerprint, Argus shows the PC's certificate for you to check before pairing.", style = JType.caption)
        }
        Spacer(Modifier.height(20.dp))
        when (status) {
            is PairStatus.Failed -> {
                Text(status.message, style = JType.small.copy(color = J.danger))
                Spacer(Modifier.height(14.dp))
            }
            is PairStatus.Success -> {
                Text("Paired with ${status.name}", style = JType.small.copy(color = J.success))
                Spacer(Modifier.height(14.dp))
            }
            is PairStatus.Working -> {
                Text("Connecting to ${status.host}…", style = JType.small)
                Spacer(Modifier.height(14.dp))
            }
            is PairStatus.Verify -> {
                Text("Check your PC", style = JType.section, modifier = Modifier.padding(bottom = 8.dp))
                Text(
                    "Make sure this matches the “Check” value under the pairing code on your PC. If it doesn't, someone may be intercepting the connection.",
                    style = JType.small,
                )
                Spacer(Modifier.height(12.dp))
                Text(PinnedTrustManager.pretty(status.fp), style = JType.body.copy(fontFamily = Mono, fontSize = 22.sp, letterSpacing = 2.sp))
                Spacer(Modifier.height(18.dp))
                PrimaryButton("It matches", { status.answer.complete(true) }, Modifier.fillMaxWidth())
                Spacer(Modifier.height(10.dp))
                SecondaryButton("Cancel", { status.answer.complete(false) }, Modifier.fillMaxWidth())
                return@Column
            }
            else -> Unit
        }
        PrimaryButton("Pair", ::submit, Modifier.fillMaxWidth(), enabled = host.isNotBlank() && code.isNotBlank(), loading = working)
    }
}

@Composable
private fun Field(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    placeholder: String,
    type: KeyboardType,
    mono: Boolean = false,
    caps: Boolean = false,
    /** The keyboard's key: on to the next box, or Done (closes the keyboard) on the last. */
    last: Boolean = false,
) {
    Column {
        Text(label, style = JType.label, modifier = Modifier.padding(bottom = 8.dp))
        val style = if (mono) JType.body.copy(fontFamily = Mono, fontSize = 18.sp, letterSpacing = 2.sp) else JType.body
        Box(
            Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(J.r6).border(1.dp, J.lineControl, J.r6).padding(horizontal = 16.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (value.isEmpty()) Text(placeholder, style = style.copy(color = J.textQuiet, letterSpacing = 0.sp, fontSize = 16.sp))
            BasicTextField(
                value, onChange, singleLine = true, textStyle = style, cursorBrush = SolidColor(J.accent),
                keyboardOptions = KeyboardOptions(
                    keyboardType = type,
                    capitalization = if (caps) KeyboardCapitalization.Characters else KeyboardCapitalization.None,
                    autoCorrectEnabled = false,
                    imeAction = if (last) androidx.compose.ui.text.input.ImeAction.Done else androidx.compose.ui.text.input.ImeAction.Next,
                ),
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = label },
            )
        }
    }
}
