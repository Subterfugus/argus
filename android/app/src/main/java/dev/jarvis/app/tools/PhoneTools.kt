package dev.jarvis.app.tools

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.provider.AlarmClock
import dev.jarvis.app.alarms.AlarmCancel
import dev.jarvis.app.net.JsonSchema
import dev.jarvis.app.net.Risk
import dev.jarvis.app.net.ToolSpec
import dev.jarvis.app.offline.MediaAction
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonPrimitive

data class ToolOutcome(val ok: Boolean, val text: String)

/**
 * The phone's capabilities, exposed to the PC brain as `phone_*` tools (advertised in
 * hello.tools) and used directly by the offline assistant. Results are short sentences
 * written to be read aloud or shown as-is.
 */
class PhoneTools(private val ctx: Context) {
    val apps = AppIndex(ctx)
    val contacts = ContactBook(ctx)
    val torch = Torch(ctx)
    val callBridge = CallBridge(ctx, contacts)

    // ───────────────────────────── Specs ─────────────────────────────

    val specs: List<ToolSpec> = listOf(
        spec(
            "phone_set_alarm", "Set an alarm on the user's phone (Android clock app).", Risk.SAFE,
            "hour" to int("Hour of day, 0-23 (24-hour clock)."),
            "minute" to int("Minute, 0-59."),
            "label" to str("Optional alarm label."),
            required = listOf("hour", "minute"),
        ),
        spec(
            "phone_set_timer", "Start a countdown timer on the user's phone. Give the length with any combination of hours/minutes/seconds.", Risk.SAFE,
            "hours" to num("Hours."),
            "minutes" to num("Minutes."),
            "seconds" to num("Seconds."),
            "label" to str("Optional timer label, e.g. \"Pasta\"."),
        ),
        // The user-talks half of calling; the PC's call_and_talk is the Argus-talks half. The PC shows the model
        // this same text whatever the app version (PHONE_CALL_DESCRIPTION in core/src/tools/runner.ts).
        spec(
            "phone_call",
            "Dial a phone number or contact on the user's phone and hand the call to the USER, who talks on it themselves; Argus says nothing on this call. " +
                "Only for \"call X for me\" / \"I want to talk to X\". If you should say, ask or tell the person anything, use call_and_talk instead.",
            Risk.RISKY,
            "contact" to str("A contact name as the user said it (\"Mom\", \"Alex\") or any phone number, e.g. \"415-555-0123\"."),
            required = listOf("contact"),
        ),
        spec(
            "phone_send_sms", "Send an SMS text message from the user's phone.", Risk.DANGEROUS,
            "contact" to str("Recipient contact name (fuzzy matched) or phone number."),
            "message" to str("The exact message text to send."),
            required = listOf("contact", "message"),
        ),
        spec(
            "phone_open_app", "Open an app on the user's phone by name (fuzzy matched against installed apps).", Risk.SAFE,
            "name" to str("App name, e.g. \"Spotify\", \"Google Maps\", \"camera\"."),
            required = listOf("name"),
        ),
        spec(
            "phone_flashlight", "Turn the phone's flashlight on, off, or toggle it.", Risk.SAFE,
            "state" to enumStr("Desired state.", "on", "off", "toggle"),
            required = listOf("state"),
        ),
        spec("phone_battery", "Get the phone's battery level and charging state.", Risk.SAFE),
        spec(
            "phone_notifications", "Summarize the phone's recent notifications (app, title, text, age).", Risk.SAFE,
            "limit" to int("Maximum notifications to include (default 8)."),
        ),
        // Reading and replying (MessageInbox). Text replies go through phone_send_sms; phone_messages says which to use.
        spec(
            "phone_messages", "Recent messages (texts, picked chat apps), newest first, with how to reply. No from = only new ones.", Risk.SAFE,
            "from" to str("Person or group."),
            "limit" to int("Max (default 5)."),
        ),
        spec(
            "phone_reply", "Reply in a chat app conversation phone_messages listed (texts: phone_send_sms).", Risk.DANGEROUS,
            "to" to str("Person or group, as phone_messages named it."),
            "app" to str("App name."),
            "message" to str("Exact reply text."),
            required = listOf("to", "app", "message"),
        ),
        spec(
            "phone_dnd", "Turn Do Not Disturb on the phone on or off.", Risk.SAFE,
            "state" to enumStr("Desired state.", "on", "off"),
            required = listOf("state"),
        ),
        spec(
            "phone_media_control", "Control media playing on the phone (Spotify, YouTube, podcasts…) or its media volume.", Risk.SAFE,
            "action" to enumStr("Media action.", *MediaAction.entries.map { it.wire }.toTypedArray()),
            required = listOf("action"),
        ),
        spec(
            "phone_find", "Ring the phone loudly (even on silent) so the user can find it. phone_find_stop stops the ringing.", Risk.SAFE,
            "seconds" to int("How long to ring, 5-120 (default 30)."),
        ),
        spec(
            "phone_find_stop",
            "Stop the phone ringing that phone_find started (\"stop ringing\", \"found it\"). Also clears its notification.",
            Risk.SAFE,
        ),
        spec(
            "phone_location",
            "Get the phone's current location: latitude/longitude, accuracy in metres, provider, fix age and the street address. " +
                "Uses GPS-level precision when the user granted precise location; if only approximate location is granted the result says so and explains how to enable precise.",
            Risk.SAFE,
        ),
        spec(
            "phone_navigate",
            "Open Google Maps (or the phone's default maps app) with directions to a destination, or a search for it.", Risk.SAFE,
            "destination" to str("Where to go: an address, place name or \"lat,lon\", e.g. \"Eiffel Tower\" or \"nearest gas station\"."),
            "mode" to enumStr("Travel mode for directions (default drive).", "drive", "walk", "transit", "bike"),
            "search_only" to JsonSchema(type = "boolean", description = "true = just show the place / search results on the map instead of starting directions."),
            required = listOf("destination"),
        ),
        spec(
            "phone_open_url", "Open an http(s) web page in the phone's browser.", Risk.SAFE,
            "url" to str("The full http:// or https:// URL."),
            required = listOf("url"),
        ),
        spec(
            "phone_shell",
            "Run a shell command on the user's Android phone with `sh -c` (toybox/mksh) and return its exit code and output (stdout+stderr, last ~8000 characters). " +
                "It runs inside the Argus app sandbox as the app's own Linux user: NO root and NO adb-shell privileges. " +
                "Works: getprop, date, uptime, df, ps (own processes), ls/cat of world- or app-readable paths (/proc/cpuinfo, /proc/meminfo, /system/build.prop, the app's files dir), ping, ip/ifconfig (partly), toybox utilities. " +
                "Mostly blocked: pm, am, cmd, settings put, dumpsys, input, screencap, svc, reading other apps' data or /sdcard without permission. " +
                "Non-interactive (stdin is empty); default working dir is the app's private files dir. Prefer the dedicated phone_* tools when one fits.",
            Risk.DANGEROUS,
            "command" to str("Shell command or short script to run with sh -c."),
            "timeout_seconds" to int("Kill after this many seconds (default ${Shell.DEFAULT_TIMEOUT_S}, max ${Shell.MAX_TIMEOUT_S})."),
            "working_dir" to str("Optional working directory: absolute path, or relative to the app's files dir."),
            required = listOf("command"),
        ),
        // "Calls for me": the PC's call engine drives these after the user approved the call on a card.
        // The PC hides the phone_callbridge_ prefix from the model, so it can't dial with them directly.
        spec(
            "phone_callbridge_lookup", "Calls for me (PC call engine only): resolve a contact name or number to the number to dial.", Risk.SAFE,
            "contact" to str("Contact name or phone number."),
            required = listOf("contact"),
        ),
        spec("phone_callbridge_check", "Calls for me (PC call engine only): permissions, call state and Bluetooth call-audio devices.", Risk.SAFE),
        spec(
            "phone_callbridge_dial", "Calls for me (PC call engine only): place an approved call. Refuses emergency, short and special numbers.", Risk.DANGEROUS,
            "number" to str("The number to dial."),
            required = listOf("number"),
        ),
        spec("phone_callbridge_hangup", "Calls for me (PC call engine only): end the current call.", Risk.SAFE),
        spec("phone_callbridge_status", "Calls for me (PC call engine only): is the phone idle, ringing or on a call.", Risk.SAFE),
        // Core only (never shown to the model): place reminders and the parking spot.
        spec(
            "phone_core_place", "Place reminders and parking (PC only): location permission and a fix (status), or save the parking spot (park).", Risk.SAFE,
            "action" to enumStr("status or park.", "status", "park"),
            "note" to str("park: e.g. \"level 3, row F\"."),
            required = listOf("action"),
        ),
        // Core only: cancelling an alarm or timer Argus knows from the calendar (alarms.cancel).
        spec(
            "phone_core_alarm", "Phone alarms (PC only): cancel an alarm in the clock app, or stop the timers Argus started.", Risk.SAFE,
            "action" to enumStr("cancel (an alarm) or cancel_timer.", "cancel", "cancel_timer"),
            "hour" to int("cancel: the alarm's hour, 0-23 (24-hour clock)."),
            "minute" to int("cancel: the alarm's minute, 0-59."),
            "label" to str("cancel: the alarm's label, used when no time is given."),
            "repeating" to JsonSchema(type = "boolean", description = "cancel: true when the alarm repeats (the clock app's alarm list is opened instead)."),
            required = listOf("action"),
        ),
    )

    // ───────────────────────────── Dispatch ─────────────────────────────

    suspend fun execute(name: String, args: JsonObject): ToolOutcome = when (name) {
        "phone_set_alarm" -> {
            val hour = args.int("hour")
            val minute = args.int("minute") ?: 0
            if (hour == null || hour !in 0..23 || minute !in 0..59) ToolOutcome(false, "Need a valid hour (0-23) and minute (0-59).")
            else setAlarm(hour, minute, args.str("label"))
        }
        "phone_set_timer" -> {
            val total = ((args.num("hours") ?: 0.0) * 3600 + (args.num("minutes") ?: 0.0) * 60 + (args.num("seconds") ?: 0.0)).toInt()
            if (total <= 0) ToolOutcome(false, "Need a timer length greater than zero.") else setTimer(total, args.str("label"))
        }
        "phone_call" -> args.str("contact")?.let { call(it) } ?: ToolOutcome(false, "Who should I call?")
        "phone_send_sms" -> {
            val to = args.str("contact")
            val msg = args.str("message")
            if (to.isNullOrBlank() || msg.isNullOrBlank()) ToolOutcome(false, "Need both a recipient and a message.") else sendSms(to, msg, undo = true)
        }
        "phone_open_app" -> args.str("name")?.let { openApp(it) } ?: ToolOutcome(false, "Which app?")
        "phone_flashlight" -> {
            val on = when (args.str("state")?.lowercase()) { "on", "true" -> true; "off", "false" -> false; else -> null }
            torch.set(on).let { ToolOutcome(it.first, it.second) }
        }
        "phone_battery" -> ToolOutcome(true, BatteryInfo.describe(ctx))
        "phone_notifications" -> JarvisNotificationListener.summarize(ctx, args.int("limit") ?: 8).let { ToolOutcome(it.first, it.second) }
        // thread/hours: the PC's catch_up only (left out of the schema the model sees).
        "phone_messages" -> MessageInbox.read(ctx, args.str("from"), args.int("limit") ?: Messages.DEFAULT_LIMIT, contacts, args.bool("thread") == true, args.int("hours"))
        "phone_reply" -> {
            val to = args.str("to")
            val msg = args.str("message")
            if (to.isNullOrBlank() || msg.isNullOrBlank()) ToolOutcome(false, "Need who to reply to and the message.") else MessageInbox.reply(ctx, to, args.str("app"), msg)
        }
        "phone_dnd" -> {
            val on = when (args.str("state")?.lowercase()) { "off", "false" -> false; else -> true }
            withContext(Dispatchers.Main) { Dnd.set(ctx, on) }.let { ToolOutcome(it.first, it.second) }
        }
        "phone_media_control" -> {
            val action = MediaAction.fromWire(args.str("action")) ?: MediaAction.TOGGLE
            ToolOutcome(true, Media.control(ctx, action))
        }
        "phone_find" -> ToolOutcome(true, Finder.ring(ctx, args.int("seconds") ?: 30))
        "phone_find_stop" -> ToolOutcome(true, if (Finder.stop()) "Stopped ringing." else "The phone wasn't ringing.")
        "phone_location" -> location()
        "phone_navigate" -> args.str("destination")?.let { navigate(it, args.str("mode"), args.bool("search_only") == true) }
            ?: ToolOutcome(false, "Where to?")
        "phone_open_url" -> args.str("url")?.let { openUrl(it) } ?: ToolOutcome(false, "Which URL?")
        "phone_shell" -> args.str("command")?.let { Shell.run(ctx, it, args.int("timeout_seconds"), args.str("working_dir")) }
            ?: ToolOutcome(false, "No command given.")
        "phone_callbridge_lookup" -> callBridge.lookup(args.str("contact") ?: "")
        "phone_callbridge_check" -> callBridge.check()
        "phone_callbridge_dial" -> args.str("number")?.let { callBridge.dial(it) } ?: ToolOutcome(false, "No number to call.")
        "phone_callbridge_hangup" -> callBridge.hangup()
        "phone_callbridge_status" -> callBridge.status()
        "phone_core_place" -> when (args.str("action")) {
            "park" -> dev.jarvis.app.places.Parking.saveForCore(ctx, args.str("note")).let { ToolOutcome(it.first, it.second) }
            else -> ToolOutcome(true, dev.jarvis.app.places.Places.status(ctx))
        }
        "phone_core_alarm" -> when (args.str("action")) {
            "cancel_timer" -> cancelTimer()
            "cancel" -> AlarmCancel.plan(args.int("hour"), args.int("minute"), args.str("label"), args.bool("repeating") == true)
                ?.let { cancelAlarm(it) }
                ?: ToolOutcome(false, "Need a valid hour (0-23) and minute (0-59).")
            else -> ToolOutcome(false, "Unknown action: use cancel or cancel_timer.")
        }
        else -> ToolOutcome(false, "This phone doesn't have a tool called $name.")
    }

    // ───────────────────────────── Actions ─────────────────────────────

    /** [okText]: what to say when the clock app took it (the assistant's short line); else the tool's own. */
    fun setTimer(seconds: Int, label: String?, okText: String? = null): ToolOutcome {
        val s = seconds.coerceIn(1, 86_400)
        val intent = Intent(AlarmClock.ACTION_SET_TIMER)
            .putExtra(AlarmClock.EXTRA_LENGTH, s)
            .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
        if (!label.isNullOrBlank()) intent.putExtra(AlarmClock.EXTRA_MESSAGE, label)
        val what = "${formatSpan(s)} timer"
        val out = launched(Launcher.start(ctx, intent, what), okText ?: "${formatSpan(s).replaceFirstChar { it.uppercase() }} timer started${label?.let { " — $it" } ?: ""}.", "No clock app handles timers on this phone.")
        if (out.ok) synchronized(timerEnds) { timerEnds += SystemClock.elapsedRealtime() + s * 1000L }
        return out
    }

    /**
     * AlarmClock.ACTION_DISMISS_TIMER only silences timers that have already fired — no public API stops
     * one that's still counting down. If a timer Argus started is still running, open the clock's timer
     * screen instead and say so, rather than claiming success.
     */
    fun cancelTimer(): ToolOutcome {
        val now = SystemClock.elapsedRealtime()
        val running = synchronized(timerEnds) {
            timerEnds.removeAll { it <= now }
            timerEnds.isNotEmpty()
        }
        if (!running) {
            return launched(Launcher.start(ctx, Intent(AlarmClock.ACTION_DISMISS_TIMER), "Dismiss timer"), "Timer dismissed.", "The clock app couldn't dismiss timers.")
        }
        return when (Launcher.start(ctx, Intent(AlarmClock.ACTION_SHOW_TIMERS), "Your timers")) {
            Launcher.Result.NOT_FOUND -> ToolOutcome(false, "The clock app doesn't let me stop a running timer, and I couldn't open it.")
            Launcher.Result.NOTIFIED -> ToolOutcome(true, "Android doesn't let other apps stop a running timer — tap the notification to open your timers.")
            Launcher.Result.STARTED -> {
                synchronized(timerEnds) { timerEnds.clear() }
                ToolOutcome(true, "Android doesn't let other apps stop a running timer, so I've opened your timers — tap stop there.")
            }
        }
    }

    fun setAlarm(hour: Int, minute: Int, label: String?, okText: String? = null): ToolOutcome {
        val intent = Intent(AlarmClock.ACTION_SET_ALARM)
            .putExtra(AlarmClock.EXTRA_HOUR, hour)
            .putExtra(AlarmClock.EXTRA_MINUTES, minute)
            .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
        if (!label.isNullOrBlank()) intent.putExtra(AlarmClock.EXTRA_MESSAGE, label)
        val time = formatClock(hour, minute)
        return launched(Launcher.start(ctx, intent, "Alarm for $time"), okText ?: "Alarm set for $time${label?.let { " — $it" } ?: ""}.", "No clock app handles alarms on this phone.")
    }

    /** Turn off an alarm: the one at [hour]:[minute] (24-hour), else the one labelled [label], else the next one. */
    fun cancelAlarm(hour: Int? = null, minute: Int? = null, label: String? = null, repeating: Boolean = false): ToolOutcome =
        AlarmCancel.plan(hour, minute, label, repeating)?.let { cancelAlarm(it) }
            ?: ToolOutcome(false, "Need a valid hour (0-23) and minute (0-59).")

    fun cancelAlarm(plan: AlarmCancel.Plan): ToolOutcome {
        val intent = when (plan.mode) {
            AlarmCancel.Mode.SHOW_LIST -> Intent(AlarmClock.ACTION_SHOW_ALARMS)
            AlarmCancel.Mode.TIME -> Intent(AlarmClock.ACTION_DISMISS_ALARM)
                .putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_TIME)
                .putExtra(AlarmClock.EXTRA_HOUR, plan.hour ?: 0)
                .putExtra(AlarmClock.EXTRA_MINUTES, plan.minute ?: 0)
            AlarmCancel.Mode.LABEL -> Intent(AlarmClock.ACTION_DISMISS_ALARM)
                .putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_LABEL)
                .putExtra(AlarmClock.EXTRA_MESSAGE, plan.label)
            AlarmCancel.Mode.NEXT -> Intent(AlarmClock.ACTION_DISMISS_ALARM)
                .putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_NEXT)
        }
        val what = if (plan.mode == AlarmCancel.Mode.SHOW_LIST) "Your alarms" else "Turn off ${AlarmCancel.what(plan, ::formatClock)}"
        return launched(Launcher.start(ctx, intent, what), AlarmCancel.doneText(plan, ::formatClock, clockOpensListOnly()), AlarmCancel.notFoundText(plan))
    }

    /** The clock app here only opens its alarm list when asked to turn one off (Samsung's): see [AlarmCancel.listOnly]. */
    fun clockOpensListOnly(): Boolean = AlarmCancel.listOnly(
        runCatching { Intent(AlarmClock.ACTION_DISMISS_ALARM).resolveActivity(ctx.packageManager)?.packageName }.getOrNull(),
    )

    fun resolveContact(who: String): ContactLookup = contacts.lookup(who)

    private fun notFound(who: String): String =
        if (!contacts.hasPermission() && !contacts.looksLikeNumber(who)) "I need contacts access on the phone to find $who."
        else "I couldn't find $who in your contacts."

    fun call(who: String): ToolOutcome = when (val r = contacts.lookup(who)) {
        is ContactLookup.Found -> callNumber(r.match)
        // Two people fit: ask which, never guess who to ring.
        is ContactLookup.Ambiguous -> ToolOutcome(false, "Not called. ${r.question}")
        ContactLookup.NotFound -> ToolOutcome(false, notFound(who))
    }

    fun callNumber(match: ContactMatch): ToolOutcome {
        val uri = Uri.fromParts("tel", match.number, null)
        val canCall = ctx.checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
        val intent = Intent(if (canCall) Intent.ACTION_CALL else Intent.ACTION_DIAL, uri)
        val label = if (match.name == match.number) match.number else match.name
        val who = match.described
        return launched(
            Launcher.start(ctx, intent, "Call $label"),
            if (canCall) "Calling $who." else "Opened the dialer for $who — tap call to connect.",
            "No phone app is available.",
        )
    }

    suspend fun sendSms(who: String, message: String, undo: Boolean = false): ToolOutcome = when (val r = contacts.lookup(who)) {
        is ContactLookup.Found -> sendSmsTo(r.match, message, undo)
        is ContactLookup.Ambiguous -> ToolOutcome(false, "Not sent. ${r.question}")
        ContactLookup.NotFound -> ToolOutcome(false, notFound(who))
    }

    /**
     * Without the SMS permission Argus can only draft the text in Messages, which Android blocks from
     * the background, so say plainly that it wasn't sent and how to allow it. With the permission,
     * wait for the network's answer before saying "Sent". [undo]: a few seconds' notification to take it back first
     * (texts the PC sends; [SmsUndo]).
     */
    suspend fun sendSmsTo(match: ContactMatch, message: String, undo: Boolean = false): ToolOutcome {
        val label = if (match.name == match.number) match.number else match.name
        val to = match.described
        if (ctx.checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
            val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:${Uri.encode(match.number)}")).putExtra("sms_body", message)
            val draft = Launcher.start(ctx, intent, "Text $label")
            val first = when (draft) {
                Launcher.Result.STARTED -> "Not sent yet: Argus isn't allowed to send texts on this phone, so I opened Messages with your text to $to. Tap send there."
                Launcher.Result.NOTIFIED -> "Not sent: Argus isn't allowed to send texts on this phone. There's a notification on the phone to finish the text to $to in Messages."
                Launcher.Result.NOT_FOUND -> "Not sent: Argus isn't allowed to send texts on this phone, and no messaging app could open."
            }
            return ToolOutcome(false, "$first $SMS_HOW")
        }
        if (undo && !SmsUndo.hold(ctx, label, message)) {
            return ToolOutcome(false, "Not sent: the user pressed Undo on the phone before the text to $to went. Don't send it again unless they ask.")
        }
        return when (val r = SmsSender.send(ctx, match.number, message)) {
            SmsSender.Result.Sent -> ToolOutcome(true, "Sent to $to: “$message”")
            SmsSender.Result.Pending -> ToolOutcome(true, "Sending to $to: the phone has it, but the network hasn't confirmed yet. It may take a moment if signal is weak.")
            is SmsSender.Result.Failed -> ToolOutcome(false, "The text to $to didn't send: ${r.why}.")
        }
    }

    fun openApp(name: String): ToolOutcome {
        val app = apps.find(name) ?: return ToolOutcome(false, "I couldn't find an app called $name.")
        val intent = ctx.packageManager.getLaunchIntentForPackage(app.packageName)
            ?: return ToolOutcome(false, "${app.label} can't be opened directly.")
        return launched(Launcher.start(ctx, intent, "Open ${app.label}"), "Opening ${app.label}.", "${app.label} couldn't be opened.")
    }

    suspend fun location(): ToolOutcome = PhoneLocation.locate(ctx)

    fun navigate(destination: String, mode: String?, searchOnly: Boolean): ToolOutcome {
        val dest = destination.trim()
        val googleMode = when (mode?.lowercase()) { "walk", "walking" -> "w"; "bike", "bicycle", "bicycling", "cycling" -> "b"; "transit" -> "r"; else -> "d" }
        val webMode = when (googleMode) { "w" -> "walking"; "b" -> "bicycling"; "r" -> "transit"; else -> "driving" }
        val gmaps = "com.google.android.apps.maps"
        val candidates = if (searchOnly) {
            listOf(
                Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=${Uri.encode(dest)}")).setPackage(gmaps),
                Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=${Uri.encode(dest)}")),
                Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/maps/search/?api=1&query=${Uri.encode(dest)}")),
            )
        } else {
            listOf(
                Intent(Intent.ACTION_VIEW, Uri.parse("google.navigation:q=${Uri.encode(dest)}&mode=$googleMode")).setPackage(gmaps),
                Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/maps/dir/?api=1&destination=${Uri.encode(dest)}&travelmode=$webMode")),
                Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=${Uri.encode(dest)}")),
            )
        }
        val pm = ctx.packageManager
        val intent = candidates.firstOrNull { it.resolveActivity(pm) != null } ?: candidates.last()
        val what = if (searchOnly) "Map: $dest" else "Directions to $dest"
        val ok = if (searchOnly) "Showing $dest on the map." else "Starting ${if (googleMode == "b") "cycling" else webMode} directions to $dest."
        return launched(Launcher.start(ctx, intent, what), ok, "No maps app is installed on the phone.")
    }

    fun openUrl(raw: String): ToolOutcome {
        val url = raw.trim().let { if (!it.contains("://")) "https://$it" else it }
        val uri = runCatching { Uri.parse(url) }.getOrNull()
        if (uri == null || uri.scheme?.lowercase() !in setOf("http", "https") || uri.host.isNullOrBlank()) {
            return ToolOutcome(false, "Only http:// and https:// links can be opened.")
        }
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        return launched(Launcher.start(ctx, intent, "Open ${uri.host}"), "Opened ${uri.host} on the phone.", "No browser is installed on the phone.")
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    private fun launched(r: Launcher.Result, ok: String, notFound: String): ToolOutcome = when (r) {
        Launcher.Result.STARTED -> ToolOutcome(true, ok)
        Launcher.Result.NOTIFIED -> ToolOutcome(
            true,
            "Android blocks this while Argus is in the background, so I've put a notification on the phone — tap it to finish. " +
                "(Turning on \"Display over other apps\" for Argus in the phone's Settings avoids this.)",
        )
        Launcher.Result.NOT_FOUND -> ToolOutcome(false, notFound)
    }

    companion object {
        /** How to let Argus send texts itself (Android may hide SMS behind "restricted settings" for apps not from the Play Store). */
        const val SMS_HOW = "To let Argus send texts itself, open Argus on the phone, then Settings → Permissions → SMS."

        /** elapsedRealtime end times of timers Argus started (process-lifetime best effort). */
        private val timerEnds = mutableListOf<Long>()

        /** 90 → "1 minute 30 seconds", 3600 → "1 hour". */
        fun formatSpan(seconds: Int): String {
            val h = seconds / 3600
            val m = seconds % 3600 / 60
            val s = seconds % 60
            fun part(v: Int, unit: String) = if (v == 0) null else "$v $unit${if (v == 1) "" else "s"}"
            return listOfNotNull(part(h, "hour"), part(m, "minute"), part(s, "second")).joinToString(" ").ifEmpty { "0 seconds" }
        }

        fun formatClock(hour: Int, minute: Int): String {
            val h12 = if (hour % 12 == 0) 12 else hour % 12
            val ampm = if (hour < 12) "AM" else "PM"
            return "%d:%02d %s".format(h12, minute, ampm)
        }

        private fun spec(name: String, description: String, risk: String, vararg props: Pair<String, JsonSchema>, required: List<String>? = null) =
            ToolSpec(
                name = name,
                description = description,
                parameters = JsonSchema(type = "object", properties = props.toMap(), required = required),
                risk = risk,
            )

        private fun str(d: String) = JsonSchema(type = "string", description = d)
        private fun int(d: String) = JsonSchema(type = "integer", description = d)
        private fun num(d: String) = JsonSchema(type = "number", description = d)
        private fun enumStr(d: String, vararg values: String) =
            JsonSchema(type = "string", description = d, enum = values.map { JsonPrimitive(it) })

        // Robust arg readers: models sometimes send numbers as strings and vice versa.
        fun JsonObject.str(k: String): String? = (this[k] as? JsonPrimitive)?.content?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
        fun JsonObject.num(k: String): Double? = (this[k] as? JsonPrimitive)?.let { it.doubleOrNull ?: it.content.trim().toDoubleOrNull() }
        fun JsonObject.int(k: String): Int? = num(k)?.toInt()
        fun JsonObject.bool(k: String): Boolean? = (this[k] as? JsonPrimitive)?.let { it.booleanOrNull ?: it.content.toBooleanStrictOrNull() }
    }
}
