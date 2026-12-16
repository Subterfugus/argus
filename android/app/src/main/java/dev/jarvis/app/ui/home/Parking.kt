package dev.jarvis.app.ui.home

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.net.Uri
import android.provider.Settings
import android.text.format.DateFormat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.jarvis.app.graph
import dev.jarvis.app.net.ParkingSpot
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.places.Parking
import dev.jarvis.app.places.ParkingPlan
import dev.jarvis.app.places.PlacePlan
import dev.jarvis.app.places.Places
import dev.jarvis.app.tools.PhoneLocation
import dev.jarvis.app.ui.components.JMenu
import dev.jarvis.app.ui.components.JMenuItem
import dev.jarvis.app.ui.components.PrimaryButton
import dev.jarvis.app.ui.components.SecondaryButton
import dev.jarvis.app.ui.components.Hairline
import dev.jarvis.app.ui.components.pressable
import dev.jarvis.app.ui.theme.J
import dev.jarvis.app.ui.theme.JIcons
import dev.jarvis.app.ui.theme.JType
import java.util.Date
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private fun open(ctx: Context, vararg uris: String) {
    for (u in uris) {
        try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(u)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        } catch (_: ActivityNotFoundException) {
        } catch (_: SecurityException) {
        }
    }
}

private fun walkTo(ctx: Context, s: ParkingSpot) =
    open(ctx, "google.navigation:q=${s.lat},${s.lon}&mode=w", "https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=walking")

private fun showOnMap(ctx: Context, s: ParkingSpot) =
    open(ctx, "geo:${s.lat},${s.lon}?q=${s.lat},${s.lon}(${Uri.encode("Your car")})", "https://www.google.com/maps/search/?api=1&query=${s.lat},${s.lon}")

/** The phone's heading from the rotation-vector sensor (degrees from north), or null without one. */
@Composable
private fun rememberHeading(): Float? {
    val ctx = LocalContext.current
    var heading by remember { mutableStateOf<Float?>(null) }
    DisposableEffect(Unit) {
        val sm = ctx.getSystemService(SensorManager::class.java)
        val sensor = sm?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
        val rot = FloatArray(9)
        val ori = FloatArray(3)
        val l = object : SensorEventListener {
            override fun onSensorChanged(e: SensorEvent) {
                SensorManager.getRotationMatrixFromVector(rot, e.values)
                SensorManager.getOrientation(rot, ori)
                val deg = ((Math.toDegrees(ori[0].toDouble()) + 360) % 360).toFloat()
                // Smooth a little so the arrow doesn't shiver.
                heading = heading?.let { h -> val d = ((deg - h + 540) % 360) - 180; (h + d * 0.2f + 360) % 360 } ?: deg
            }

            override fun onAccuracyChanged(s: Sensor?, a: Int) {}
        }
        if (sensor != null) sm.registerListener(l, sensor, SensorManager.SENSOR_DELAY_UI)
        onDispose { sm?.unregisterListener(l) }
    }
    return heading
}

/** "Find my car": where it is, how long ago, how far and which way; walk there in the maps app. Works offline. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ParkingSheet(saveNow: Boolean, onDismiss: () -> Unit) {
    val ctx = LocalContext.current
    val state by Parking.state(ctx).collectAsStateWithLifecycle()
    val spot = state?.let { ParkingPlan.current(it) }
    val scope = rememberCoroutineScope()
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var here by remember { mutableStateOf<android.location.Location?>(null) }
    val heading = rememberHeading()
    val now = rememberNow(null)
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    val save: () -> Unit = {
        if (!saving) {
            saving = true
            error = null
            scope.launch {
                runCatching { Parking.saveHere(ctx) }
                    .onSuccess { Places.launch { Parking.sync(ctx.applicationContext) } }
                    .onFailure { error = it.message ?: "Couldn't save the spot." }
                saving = false
            }
        }
    }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { save() }
    val saveOrAsk: () -> Unit = {
        if (PhoneLocation.access(ctx) == dev.jarvis.app.tools.LocationAccess.OFF) {
            ask.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
        } else save()
    }
    LaunchedEffect(saveNow) { if (saveNow) saveOrAsk() }
    // Where the phone is now, for the distance and the arrow; refreshed while the sheet is open.
    LaunchedEffect(spot?.at) {
        if (spot == null) return@LaunchedEffect
        while (true) {
            PhoneLocation.fixFor(ctx, highAccuracy = true, maxAgeMs = 60_000)?.let { here = it }
            delay(15_000)
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        containerColor = J.elevated,
        shape = J.sheet,
        dragHandle = { Box(Modifier.padding(top = 10.dp, bottom = 6.dp).size(width = 32.dp, height = 3.dp).clip(J.r6).background(J.hairlineStrong)) },
        scrimColor = J.bg.copy(alpha = 0.6f),
    ) {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (spot == null) {
                Text("Where you parked", style = JType.title)
                Text("Save the spot when you leave the car. It stays on this phone and works without a connection.", style = JType.small.copy(color = J.textDim))
                error?.let { Text(it, style = JType.small.copy(color = J.danger)) }
                PrimaryButton(if (saving) "Getting a fix…" else "Save parking spot", saveOrAsk, Modifier.fillMaxWidth(), icon = JIcons.MapPin, loading = saving)
            } else {
                val loc = here
                val dist = loc?.let { PlacePlan.distance(it.latitude, it.longitude, spot.lat, spot.lon) }
                val bearing = loc?.let { ParkingPlan.bearing(it.latitude, it.longitude, spot.lat, spot.lon) }
                Text("Your car", style = JType.title)
                Text(
                    "Parked ${ParkingPlan.ago(now - spot.at)} · ${DateFormat.getTimeFormat(ctx).format(Date(spot.at))}",
                    style = JType.small.copy(color = J.textDim),
                )
                spot.address?.let { Text(it, style = JType.body, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                spot.accuracyM?.takeIf { it > 30 }?.let {
                    Text("Saved with a rough fix: accurate to about ${ParkingPlan.distanceText(it)}.", style = JType.caption.copy(color = J.warm))
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier.size(56.dp).clip(CircleShape).border(1.dp, J.lineControl, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (bearing != null && dist != null && dist >= 15) {
                            // Relative to where the phone points when there's a compass, else to north.
                            Icon(JIcons.ArrowUp, null, tint = J.accent, modifier = Modifier.size(26.dp).rotate((bearing - (heading ?: 0f)).toFloat()))
                        } else {
                            Icon(JIcons.MapPin, null, tint = J.accent, modifier = Modifier.size(24.dp))
                        }
                    }
                    Spacer(Modifier.width(14.dp))
                    Column {
                        Text(
                            when {
                                dist == null -> "Finding you…"
                                dist < 15 -> "You're at the car"
                                else -> ParkingPlan.distanceText(dist)
                            },
                            style = JType.title.copy(fontSize = 24.sp, lineHeight = 30.sp),
                        )
                        if (dist != null && dist >= 15 && bearing != null) {
                            Text(
                                if (heading != null) "Follow the arrow" else "${ParkingPlan.compass(bearing).replaceFirstChar { it.uppercase() }} of you (arrow points north-up)",
                                style = JType.caption.copy(color = J.textDim),
                            )
                        }
                    }
                }
                NoteField(spot.note) { n -> Parking.update(ctx) { ParkingPlan.note(it, n) }; Places.launch { Parking.sync(ctx.applicationContext) } }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    PrimaryButton("Walk there", { walkTo(ctx, spot) }, Modifier.weight(1f), icon = JIcons.ArrowRight)
                    SecondaryButton("Map", { showOnMap(ctx, spot) }, Modifier.weight(1f), icon = JIcons.MapPin)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SecondaryButton("Picked up", {
                        Parking.update(ctx) { ParkingPlan.clear(it, System.currentTimeMillis()) }
                        Places.launch { Parking.sync(ctx.applicationContext) }
                    }, Modifier.weight(1f), icon = JIcons.Check)
                    SecondaryButton(if (saving) "Saving…" else "Save here", saveOrAsk, Modifier.weight(1f), icon = JIcons.Refresh, enabled = !saving)
                }
                error?.let { Text(it, style = JType.small.copy(color = J.danger)) }
            }
            val history = state?.history.orEmpty().filter { it.at != spot?.at }.take(5)
            if (history.isNotEmpty()) {
                Text("Earlier", style = JType.section, modifier = Modifier.padding(top = 6.dp))
                history.forEach { h ->
                    Hairline()
                    Row(
                        Modifier.fillMaxWidth().pressable({ showOnMap(ctx, h) }).heightIn(min = 52.dp).padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(JIcons.MapPin, null, tint = J.textDim, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(h.address ?: "%.5f, %.5f".format(h.lat, h.lon), style = JType.small, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(listOfNotNull(ParkingPlan.ago(now - h.at), h.note).joinToString(" · "), style = JType.caption.copy(color = J.textDim), maxLines = 1)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun NoteField(note: String?, onSave: (String?) -> Unit) {
    var text by remember(note) { mutableStateOf(note.orEmpty()) }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(J.r6).border(1.dp, J.lineControl, J.r6).padding(horizontal = 14.dp, vertical = 13.dp),
    ) {
        if (text.isEmpty()) Text("Add a note: level 3, row F", style = JType.body.copy(color = J.textQuiet))
        BasicTextField(
            value = text,
            onValueChange = { text = it.take(120) },
            textStyle = JType.body.copy(color = J.text),
            cursorBrush = SolidColor(J.accent),
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { onSave(text) }),
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Parking note" },
        )
    }
    // Save as they type stops (no Save button to find).
    LaunchedEffect(text) {
        if (text == note.orEmpty()) return@LaunchedEffect
        delay(1_200)
        onSave(text)
    }
}

/** Home's button: "Parked here" (one tap saves) or "Your car · 2 h ago". */
@Composable
fun ParkingChip(onOpen: (save: Boolean) -> Unit) {
    val ctx = LocalContext.current
    val state by Parking.state(ctx).collectAsStateWithLifecycle()
    val spot = state?.let { ParkingPlan.current(it) }
    val now = rememberNow(null)
    SecondaryButton(
        if (spot == null) "Parked here" else "Your car · ${ParkingPlan.ago(now - spot.at)}",
        { onOpen(spot == null) },
        icon = JIcons.MapPin,
    )
}

/**
 * Place reminders this phone watches, under Next up: "Take the bins out · when you arrive at Home". A line about
 * the missing "Allow all the time" permission comes first, since without it none of them can go off.
 */
@Composable
fun PlaceLines(timers: List<TimerInfo>, onCancel: (TimerInfo) -> Unit, modifier: Modifier = Modifier) {
    val ctx = LocalContext.current
    val me = ctx.graph.prefs.deviceId
    val mine = timers.filter { it.place != null && it.place.deviceId == me }
    if (mine.isEmpty()) return
    val now = rememberNow(null)
    val access = remember(now / 30_000) { Places.access(ctx) }
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        if (!access.background || !access.precise) {
            val bg = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
                if (!ok) ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            Row(
                Modifier
                    .heightIn(min = 48.dp)
                    .clip(J.r6)
                    .pressable({
                        if (!access.precise) ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        else bg.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                    })
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(JIcons.Alert, null, tint = J.warm, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(9.dp))
                Text(
                    if (!access.precise) "Place reminders need precise location. Tap to allow it."
                    else "Place reminders need location “Allow all the time”. Tap to allow it.",
                    style = JType.small.copy(color = J.warm),
                )
            }
        }
        mine.take(3).forEach { t -> PlaceLine(t, onCancel) }
        if (mine.size > 3) Text("${mine.size - 3} more at places", style = JType.caption.copy(color = J.textQuiet))
    }
}

@Composable
private fun PlaceLine(t: TimerInfo, onCancel: (TimerInfo) -> Unit) {
    val p = t.place ?: return
    var menu by remember { mutableStateOf(false) }
    val whenText = "${if (p.every) "every time you" else "when you"} ${if (p.on == "leave") "leave" else "arrive at"} ${p.name}"
    Box {
        Row(
            Modifier
                .heightIn(min = 48.dp)
                .clip(J.r6)
                .pressable({ menu = true })
                .padding(horizontal = 14.dp, vertical = 8.dp)
                .semantics(mergeDescendants = true) { contentDescription = "${t.label}, $whenText. Tap to cancel." },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(JIcons.MapPin, null, tint = J.textDim, modifier = Modifier.size(15.dp))
            Spacer(Modifier.width(9.dp))
            Text(t.label, style = JType.small.copy(color = J.text), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            Spacer(Modifier.width(8.dp))
            Text(whenText + if (t.paused) " (paused)" else "", style = JType.small.copy(color = J.textQuiet), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
        }
        JMenu(menu, { menu = false }) {
            JMenuItem(if (p.every) "Stop" else "Cancel", JIcons.Close, {
                menu = false
                onCancel(t)
            }, color = J.danger)
        }
    }
}
