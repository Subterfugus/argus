@file:Suppress("PropertyName")

package dev.jarvis.app.net

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/*
 * Hand-written mirror of protocol/src/index.ts (THE wire contract).
 * Field names are the JSON keys; keep them identical to the TypeScript.
 * String-typed unions (status, role, risk, …) are kept as String for forward
 * compatibility: an unknown value from a newer core must never crash the phone.
 */

const val PROTOCOL_VERSION = 1
const val REMOTE_PORT = 7718

/** Shared JSON configuration: tolerant on input, compact on output, no nulls on the wire. */
val WireJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
    coerceInputValues = true
    isLenient = true
}

// ───────────────────────────── Primitives ─────────────────────────────

object Risk {
    const val SAFE = "safe"
    const val RISKY = "risky"
    const val DANGEROUS = "dangerous"
}

object VoiceStates {
    const val OFF = "off"
    const val IDLE = "idle"
    const val LISTENING = "listening"
    const val THINKING = "thinking"
    const val SPEAKING = "speaking"
}

object ToolStatus {
    const val PENDING_CONFIRMATION = "pending-confirmation"
    const val RUNNING = "running"
    const val DONE = "done"
    const val ERROR = "error"
    const val DENIED = "denied"
}

object Sources {
    const val PHONE_TEXT = "phone-text"
    const val PHONE_VOICE = "phone-voice"
    /** ADDITIVE (1.3): the Android share sheet. */
    const val PHONE_SHARE = "phone-share"

    /** True for anything typed, said or shared on a phone. */
    fun isPhone(source: String?): Boolean = source?.startsWith("phone-") == true
}

@Serializable
data class DeviceInfo(
    val id: String,
    val name: String,
    val kind: String = "android",
    val appVersion: String,
)

@Serializable
data class JsonSchema(
    val type: String,
    val description: String? = null,
    val properties: Map<String, JsonSchema>? = null,
    val required: List<String>? = null,
    val enum: List<JsonElement>? = null,
    val items: JsonSchema? = null,
)

@Serializable
data class ToolSpec(
    val name: String,
    val description: String,
    val parameters: JsonSchema,
    val risk: String,
)

// ───────────────────────────── Domain objects ─────────────────────────────

@Serializable
data class ConversationSummary(
    val id: String,
    val title: String = "",
    val updatedAt: Long = 0,
    val provider: String = "",
    val model: String = "",
    val messageCount: Int = 0,
    /** ADDITIVE: when the chat started (epoch ms). */
    val createdAt: Long? = null,
    /** ADDITIVE: when the user settled (filed away) the chat; null = open. Sending a message reopens it. */
    val settledAt: Long? = null,
    /** ADDITIVE (1.5): true = someone picked this chat's model; false = it follows the PC's default (provider/model
     *  above then show that default). null = a PC before 1.5. */
    val pinned: Boolean? = null,
) {
    val settled: Boolean get() = settledAt != null
}

@Serializable
data class ToolCallView(
    val id: String,
    val name: String,
    val label: String = "",
    val args: JsonElement? = null,
    val status: String = ToolStatus.RUNNING,
    val result: String? = null,
    val device: String? = null,
    /** ADDITIVE (visuals): protocol `Visual` (map/chart/table/card/…), kept raw and read leniently by ui/chat/Visuals.kt. */
    val visual: JsonElement? = null,
)

@Serializable
data class ChatMessage(
    val id: String,
    val conversationId: String,
    val role: String,
    val text: String = "",
    val createdAt: Long = 0,
    val provider: String? = null,
    val model: String? = null,
    val toolCalls: List<ToolCallView>? = null,
    val source: String? = null,
    val error: String? = null,
    /** ADDITIVE (1.3): files/images attached to a user message (metadata only). */
    val attachments: List<Attachment>? = null,
    val modelLabel: String? = null,
)

/** ADDITIVE (1.3): one attachment on a user message. */
@Serializable
data class Attachment(
    val id: String = "",
    val name: String = "",
    val mime: String = "",
    val bytes: Long = 0,
    /** "image" | "document" | "text" (kept as String for forward compatibility). */
    val kind: String = "document",
    /** Images only: data:image/jpeg;base64,… thumbnail (≤ ~320 px). */
    val thumb: String? = null,
    /** Documents/text: characters of text core extracted (0 = nothing readable). */
    val chars: Int? = null,
)

/** ADDITIVE (1.3): a file sent with chat.send (max 20 MB decoded, 5 per message). */
@Serializable
data class AttachmentUpload(
    val name: String,
    val mime: String,
    /** File contents, base64 without a data: prefix. */
    val dataBase64: String,
    /** Images: client-made data:image/jpeg;base64 thumbnail (≤ 320 px). */
    val thumb: String? = null,
)

// ───────────────────────────── Timers (ADDITIVE 1.3) ─────────────────────────────

/** When a timer/reminder/routine repeats. Times are local wall-clock "HH:MM" (24 h). */
@Serializable
data class Repeat(
    /** "daily" | "weekdays" | "weekly" | "interval"; ADDITIVE (1.9) "monthly" | "yearly". */
    val freq: String = "daily",
    /** weekly only: 0 = Sunday … 6 = Saturday. */
    val days: List<Int>? = null,
    val time: String? = null,
    /** interval only: minutes between runs. */
    val everyMinutes: Int? = null,
    /** ADDITIVE (1.9): every N days/weeks/months (absent = 1). With "monthly"/"yearly" (also 1.9) or N > 1 the
     *  phone doesn't work out the next run itself (see BackupPlan.nextOccurrence). */
    val interval: Int? = null,
)

object TimerKinds {
    const val TIMER = "timer"
    const val REMINDER = "reminder"
    const val ROUTINE = "routine"
}

@Serializable
data class TimerInfo(
    val id: String,
    /** "timer" | "reminder" | "routine". */
    val kind: String = TimerKinds.REMINDER,
    val label: String = "",
    /** Next fire time, epoch ms. */
    val dueAt: Long = 0,
    val createdAt: Long = 0,
    val repeat: Repeat? = null,
    val prompt: String? = null,
    val conversationId: String? = null,
    /** ADDITIVE (1.6): a paused routine or repeating reminder (listed, doesn't fire). */
    val paused: Boolean = false,
    /** ADDITIVE (1.9): a place reminder (dueAt 0): the phone named by [PlaceTrigger.deviceId] watches the place. */
    val place: PlaceTrigger? = null,
    /** ADDITIVE (1.11): a scheduled call from Argus to the user's own number (a routine with this set). */
    val call: ScheduledCall? = null,
    /** ADDITIVE (1.16): a reminder that turns into a call from Argus when it isn't answered within this many minutes. */
    val callAfterMin: Int? = null,
)

/** ADDITIVE (1.11): what a scheduled call to the user is for. Listed, paused and deleted here; set up on the PC. */
@Serializable
data class ScheduledCall(
    val purpose: String = "",
    /** "wake" | "briefing" | "reminder" | "checkin" | "custom". */
    val kind: String = "custom",
    val retries: Int? = null,
    val snoozed: Int? = null,
)

/** ADDITIVE (1.9): where and when a place reminder goes off. */
@Serializable
data class PlaceTrigger(
    val name: String = "",
    val lat: Double,
    val lon: Double,
    val radiusM: Double = 150.0,
    /** "arrive" | "leave". */
    val on: String = "arrive",
    /** Every time (at most once every few hours). */
    val every: Boolean = false,
    val deviceId: String = "",
    val firedAt: Long? = null,
)

/** ADDITIVE (1.9): where the car was left. Newest [at] wins between the phone and the PC. */
@Serializable
data class ParkingSpot(
    val lat: Double,
    val lon: Double,
    val accuracyM: Double? = null,
    val at: Long,
    val note: String? = null,
    val address: String? = null,
    /** Picked up: the spot is gone. */
    val cleared: Boolean = false,
)

@Serializable
data class ProviderInfo(
    val id: String,
    val label: String,
    val available: Boolean = false,
    val detail: String? = null,
    val models: List<ModelInfo> = emptyList(),
)

@Serializable
data class ModelInfo(
    val id: String,
    val label: String = id,
    val tier: String = "standard",
    val installed: Boolean? = null,
    val sizeBytes: Long? = null,
    val recommended: Boolean? = null,
)

@Serializable
data class PersonaSettings(
    val name: String = "Argus",
    val preset: String = "butler",
    val customPrompt: String? = null,
    val userName: String = "",
    val honorific: String = "",
    val voice: String = "",
    val speechRate: Double = 1.0,
)

@Serializable
data class VoiceSettings(
    val enabled: Boolean = true,
    val wakeWord: Boolean = false,
    val wakeSensitivity: Double = 0.5,
    val pushToTalkHotkey: String = "",
    val overlayHotkey: String = "",
    val inputDevice: String? = null,
    val outputDevice: String? = null,
    val speakReplies: Boolean = true,
)

@Serializable
data class AppearanceSettings(val orb: String = "ice", val scene: String = "void")

/** ADDITIVE (1.3): quiet hours window, local "HH:MM". [until] ADDITIVE: epoch ms of a temporary "quiet until 7". */
@Serializable
data class QuietHours(val enabled: Boolean = false, val start: String = "22:30", val end: String = "07:00", val until: Long? = null)

/** ADDITIVE (1.3): how timers, reminders and routines get your attention. */
@Serializable
data class AnnounceSettings(val speak: Boolean = false, val quietHours: QuietHours = QuietHours())

/** ADDITIVE (1.3): run the briefing by itself the first time the PC is used each morning. */
@Serializable
data class BriefingSettings(val auto: Boolean = false)

@Serializable
data class LocationSetting(val name: String, val lat: Double, val lon: Double)

/** ADDITIVE: a phone app the notification digest may read (picked on the phone). */
@Serializable
data class NoticeApp(val pkg: String, val name: String = "")

/** ADDITIVE: what Argus may tell the user without being asked (core/src/notices). */
@Serializable
data class NoticeSettings(
    val leaveTime: Boolean = true,
    val deliveries: Boolean = true,
    val digest: Boolean = false,
    val apps: List<NoticeApp> = emptyList(),
    val muted: List<String> = emptyList(),
    /** ADDITIVE (1.16): notices about coding agents (T3 Code): "all" (also when absent), "waiting" = only one that
     *  needs the user, "off". */
    val agents: String? = null,
    /** ADDITIVE (1.16): kinds of notice switched off ("mail", "watcher", "money", "system", "study"). */
    val quiet: List<String> = emptyList(),
)

@Serializable
data class Settings(
    val persona: PersonaSettings = PersonaSettings(),
    val provider: String = "ollama",
    val model: String = "",
    val fastModel: String = "",
    val autonomy: String = "auto",
    val voice: VoiceSettings = VoiceSettings(),
    val location: LocationSetting? = null,
    val units: String = "metric",
    val launchAtLogin: Boolean = true,
    val remoteAccess: Boolean = true,
    val appearance: AppearanceSettings = AppearanceSettings(),
    /** ADDITIVE (1.3): absent from older cores. */
    val announce: AnnounceSettings? = null,
    /** ADDITIVE (1.3): absent from older cores. */
    val briefing: BriefingSettings? = null,
    /** ADDITIVE: absent from older cores (then nothing is forwarded). */
    val notices: NoticeSettings? = null,
    /** ADDITIVE (money): forward card and bank alerts to the PC's ledger. Absent = off. */
    val money: MoneySettings? = null,
    /** ADDITIVE (1.15): Proton Pass sign-ins (Vault.kt). The phone only shows it; the PC changes it. */
    val vault: VaultSettings? = null,
)

/** ADDITIVE (money): the PC's switch for card and bank alerts from this phone (core/src/money). */
@Serializable
data class MoneySettings(val phoneIntake: Boolean = false)

@Serializable
data class PairingPayload(
    val v: Int = 1,
    val name: String = "",
    val hosts: List<String> = emptyList(),
    val port: Int = REMOTE_PORT,
    val fp: String = "",
    val code: String = "",
)

@Serializable
data class ConfirmRequest(
    val confirmId: String,
    val conversationId: String = "",
    val toolName: String = "",
    val title: String = "",
    val detail: String = "",
    val risk: String = Risk.RISKY,
    val expiresAt: Long = 0,
    /** "desktop" = only the PC may approve (dangerous PC actions); phones may still deny. */
    val approveOn: String = "any",
)

// ───────────────────────────── Client → Core ─────────────────────────────

@Serializable
data class HelloMsg(
    val t: String = "hello",
    val protocol: Int = PROTOCOL_VERSION,
    val device: DeviceInfo,
    val token: String,
    val tools: List<ToolSpec>? = null,
)

@Serializable
data class PairMsg(
    val t: String = "pair",
    val protocol: Int = PROTOCOL_VERSION,
    val device: DeviceInfo,
    val code: String,
)

@Serializable
data class RpcMsg(
    val t: String = "rpc",
    val id: String,
    val method: String,
    val params: JsonObject,
)

@Serializable
data class ToolResultMsg(
    val t: String = "tool.result",
    val callId: String,
    val ok: Boolean,
    val result: String,
)

// ───────────────────────────── Core → Client ─────────────────────────────

@Serializable
data class WelcomeMsg(
    val t: String = "welcome",
    val protocol: Int = PROTOCOL_VERSION,
    val coreVersion: String = "",
    val desktopName: String = "",
    val settings: Settings = Settings(),
    val voiceState: String = VoiceStates.IDLE,
    /** Confirmations still waiting at connect time (authoritative; null from older cores). */
    val pendingConfirms: List<ConfirmRequest>? = null,
    /** ADDITIVE (1.12): the PC's addresses now; merged into the pairing (the certificate pin stays). */
    val hosts: List<String>? = null,
    /** ADDITIVE (1.12): its LAN adapters, for "Wake <PC>". */
    val wake: List<WakeTarget>? = null,
    /** ADDITIVE (1.14): the PC's always-on listening is on (absent = off, or a core before 1.14). */
    val alwaysOn: Boolean? = null,
    /** ADDITIVE (1.18): the PC enforces chat.send `locked` itself (absent = an older PC that ignores it). */
    val lockedTurns: Boolean = false,
    @kotlinx.serialization.Transient val session: ConnState.Connected? = null,
)

/** One LAN adapter of the PC that a Wake-on-LAN magic packet can wake. */
@Serializable
data class WakeTarget(val mac: String, val address: String = "", val broadcast: String = "")

@Serializable
data class PairedMsg(val t: String = "paired", val token: String, val desktopName: String = "")

@Serializable
data class RpcResultMsg(
    val t: String = "rpc.result",
    val id: String,
    val ok: Boolean,
    val result: JsonElement? = null,
    val error: String? = null,
)

@Serializable
data class ToolInvokeMsg(
    val t: String = "tool.invoke",
    val callId: String,
    val name: String,
    val args: JsonObject = JsonObject(emptyMap()),
)

/** Envelope for `{t:"ev", ev, data}`; `data` is decoded per event name. */
@Serializable
data class EventMsg(
    val t: String = "ev",
    val ev: String,
    val data: JsonElement? = null,
    @kotlinx.serialization.Transient val session: ConnState.Connected? = null,
)

/**
 * ADDITIVE (1.14) `computer.state`: Argus using the PC's screen (computer_task). Cores from 1.15 send it to paired
 * phones too; `active: false` (or a null `computer.state` result) = nothing running.
 */
@Serializable
data class ComputerUseState(
    val active: Boolean = false,
    /** The task in the user's words. */
    val task: String = "",
    /** "acting", "thinking" or "asking" (a card waits for the user). */
    val phase: String = "thinking",
    val steps: Int = 0,
    val conversationId: String? = null,
    val stopKey: String = "",
)

/**
 * ADDITIVE (1.19) `browser.job`: a browser job (browser_task) running in Argus's browser on the PC, the built-in one
 * ("app") or Argus's Chrome. Null (or a null `browser.job` result) = none. Stop is `browser.stop` (any client).
 */
@Serializable
data class BrowserJobState(
    val active: Boolean = false,
    /** The job in the model's words. */
    val task: String = "",
    val steps: Int = 0,
    /** The step under way or just done ("Clicking “Book a table”"). */
    val step: String? = null,
    val conversationId: String? = null,
    val browser: String = "app",
    /** Other jobs running at the same time (Stop ends them too). */
    val more: Int = 0,
)

// ── Event payloads ──

@Serializable
data class MessageDelta(val conversationId: String, val messageId: String, val delta: String)

@Serializable
data class ToolUpdate(val conversationId: String, val messageId: String, val call: ToolCallView)

@Serializable
data class ConfirmResolved(val confirmId: String, val approved: Boolean)

@Serializable
data class NotifyEvent(
    val id: String,
    val title: String,
    val body: String = "",
    val level: String = "info",
    /** ADDITIVE (1.3): a timer/reminder/routine that fired (offer Snooze). */
    val timerId: String? = null,
    /** ADDITIVE (1.3): conversation to open when the notification is tapped. */
    val conversationId: String? = null,
    /** ADDITIVE (1.3): quiet hours: show it without sound or vibration. */
    val silent: Boolean = false,
    /** ADDITIVE (1.7): the runs it's about, "<id>~<dueAt>": cancels this phone's backup alarms for them. */
    val runKeys: List<String>? = null,
    /** ADDITIVE (1.16): this reminder becomes a phone call from Argus in this many minutes unless it's answered
     *  (Snooze, or timers.ack: Got it, a tap, a swipe). */
    val callInMin: Int? = null,
)

/** ADDITIVE (1.3): messages deleted from a conversation (chat.retry / chat.edit). */
@Serializable
data class MessagesRemoved(val conversationId: String, val messageIds: List<String> = emptyList())

@Serializable
data class TtsChunk(
    val streamId: String,
    val seq: Int,
    val final: Boolean,
    val sampleRate: Int,
    val wavBase64: String,
    /** The phone request this audio belongs to (absent for voice.speak previews). */
    val clientTurnId: String? = null,
)

// ── RPC results ──

/** ADDITIVE (1.5): a message sent while Argus was still answering in that chat; core sends it after that reply. */
@Serializable
data class QueuedMessage(
    val id: String,
    val conversationId: String,
    val text: String = "",
    val createdAt: Long = 0,
    val source: String? = null,
    val attachments: List<Attachment>? = null,
    /**
     * ADDITIVE (1.19.1): it was waiting when the backup the owner restored on the PC was made, so it may have been
     * sent before. It never sends by itself: only chat.queueRelease (Send) puts it back in the sending order.
     * On the wire `held`; called `restored` here so it isn't mixed up with the phone's own held messages
     * ("Send when PC is back", [dev.jarvis.app.assistant.HeldMessage]). Absent from an older PC = false.
     */
    @SerialName("held") val restored: Boolean = false,
)

/** The chat.queue event: [items] is the whole waiting list (empty = nothing waiting). */
@Serializable
data class ChatQueue(val conversationId: String, val items: List<QueuedMessage> = emptyList())

@Serializable
data class ChatSendResult(
    val conversationId: String,
    val userMessageId: String,
    val assistantMessageId: String,
    /** ADDITIVE (1.5): the PC was still answering in that chat, so the message waits and is sent after that reply. */
    val queued: Boolean? = null,
)

@Serializable
data class ConversationDetail(
    val conversation: ConversationSummary,
    val messages: List<ChatMessage> = emptyList(),
    val syncToken: String? = null,
    val appended: Boolean = false,
)

@Serializable
data class BriefingResult(val conversationId: String)

/**
 * ADDITIVE (1.3.3): an app update the main PC can hand to this phone ("update.check").
 * Offered only when the PC's APK is newer than our hello appVersion.
 */
@Serializable
data class DeviceUpdate(
    val platform: String = "android",
    val version: String,
    /** Android only: the APK's versionCode. */
    val versionCode: Int? = null,
    /** Bytes. */
    val size: Long,
    /** Lowercase hex SHA-256 of the APK: check it before installing. */
    val sha256: String,
    /** One-time HTTPS GET path on the same host, port and pinned certificate as /ws ("/update/3f9c…"), valid 30 minutes. */
    val path: String,
    /** The main PC's name, for "Update from <name>". */
    val from: String = "",
)

/** ADDITIVE (1.7): one result of conversations.search. */
@Serializable
data class ConversationSearchHit(
    val conversation: ConversationSummary,
    /** The best-matching message; null when only the title matched. */
    val messageId: String? = null,
    val role: String? = null,
    val snippet: SearchSnippet? = null,
    val titleMatch: Boolean = false,
    val matches: Int = 0,
)

/** Plain text around the match; [ranges] are the matched words as [start, end) offsets into [text]. */
@Serializable
data class SearchSnippet(val text: String = "", val ranges: List<List<Int>> = emptyList())

/** ADDITIVE (1.7): a quick-capture list (lists.list / lists.updated). Items in display order. */
@Serializable
data class UserList(
    val id: String,
    val name: String = "",
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val items: List<UserListItem> = emptyList(),
)

@Serializable
data class UserListItem(
    val id: String,
    val text: String = "",
    val done: Boolean = false,
    val createdAt: Long = 0,
    val doneAt: Long? = null,
    /** ADDITIVE (1.7): when it last changed (text or ticked); absent from older cores. */
    val updatedAt: Long? = null,
)

/** A row of a checklist visual: its saved item id (when the visual shows a saved list), text, ticked. */
data class ChecklistRow(val id: String?, val text: String, val detail: String?, val done: Boolean)

/**
 * Rows for a checklist visual. With a saved list (visual listId) the phone has, the list as it is now;
 * otherwise the snapshot in the visual (older cores, a deleted list).
 */
fun checklistRows(snapshot: List<ChecklistRow>, live: UserList?): List<ChecklistRow> =
    live?.items?.take(60)?.map { ChecklistRow(it.id, it.text, null, it.done) } ?: snapshot

/** ADDITIVE (1.8): how an Argus calendar event repeats (core CalendarRepeat). */
@Serializable
data class CalendarRepeat(
    /** "daily" | "weekly" | "monthly" | "yearly". */
    val freq: String,
    /** Every N days/weeks/months/years (absent = 1). */
    val interval: Int? = null,
    /** weekly: 0 = Sunday … 6 = Saturday. */
    val days: List<Int>? = null,
    /** monthly: the nth (1..4, -1 = last) of the start's weekday. */
    val nth: Int? = null,
    /** Last day, "YYYY-MM-DD", inclusive. */
    val until: String? = null,
    val count: Int? = null,
)

/**
 * calendar.events: one occurrence. ADDITIVE (1.8): `source` "jarvis" = Argus's own calendar (editable); "feed" or
 * absent = a linked calendar (read-only).
 */
@Serializable
data class CalendarEvent(
    val id: String,
    val feedId: String = "",
    val title: String = "",
    val start: Long = 0,
    val end: Long? = null,
    val allDay: Boolean = false,
    val location: String? = null,
    val due: Boolean = false,
    val source: String? = null,
    val calendarName: String? = null,
    /** The stored event (a whole series for a repeating one). */
    val eventId: String? = null,
    /** Repeating events: this occurrence's original start; names "this one" in calendar.update/delete. */
    val occurrence: Long? = null,
    val repeat: CalendarRepeat? = null,
    val notes: String? = null,
    /** Minutes before the start (0 = at the start). */
    val alerts: List<Int>? = null,
    val tz: String? = null,
    val updatedAt: Long? = null,
    /**
     * ADDITIVE (alarms on the calendar): something Argus set to go off (a PC reminder, timer, routine or call, or an
     * alarm or timer in a phone's clock app). feedId "alarms", read-only, never with alerts of its own: it rings
     * through its own path only (timers, or the phone's clock app).
     */
    val alarm: CalendarAlarmInfo? = null,
) {
    val editable: Boolean get() = alarm == null && (source == "jarvis" || feedId == "jarvis") && eventId != null
}

/** ADDITIVE (alarms on the calendar): what a calendar entry Argus set is (core CalendarAlarmInfo). */
@Serializable
data class CalendarAlarmInfo(
    /** "reminder" | "timer" | "routine" | "call" (this PC's: `id` for timers.cancel) | "phone-alarm" | "phone-timer" (`id` for alarms.cancel). */
    val kind: String,
    val id: String = "",
    /** What it's for ("Gym"); "" = no name. */
    val label: String = "",
    /** "pending" | "fired" | "missed" | "cancelled" | "paused". */
    val state: String = "pending",
    /** Phone ones: the phone's name. */
    val device: String? = null,
    /** How it repeats, in words ("every weekday at 07:00"). */
    val repeat: String? = null,
    /** Went off at a place or a moment rather than a time ("when you arrive at Home"). */
    val trigger: String? = null,
) {
    val onPhone: Boolean get() = kind == PHONE_ALARM || kind == PHONE_TIMER

    companion object {
        const val PHONE_ALARM = "phone-alarm"
        const val PHONE_TIMER = "phone-timer"
        const val PENDING = "pending"
        const val CANCELLED = "cancelled"
    }
}

/**
 * ADDITIVE (alarms on the calendar): an alarm or timer this phone set or cancelled in its clock app by itself, while
 * the PC was out of reach (alarms.report).
 */
@Serializable
data class PhoneAlarmReport(
    /** Unique per action: the same key again is ignored by core. */
    val key: String,
    /** "set" | "cancel". */
    val action: String,
    /** "alarm" | "timer". */
    val kind: String,
    /** alarm: 24-hour clock time. A cancel without them = "the next alarm". */
    val hour: Int? = null,
    val minute: Int? = null,
    /** alarm: weekdays it repeats on, 0 = Sunday … 6 = Saturday (absent = once). */
    val days: List<Int>? = null,
    /** timer: length in seconds. */
    val seconds: Int? = null,
    val label: String? = null,
    /** When it was done on the phone (epoch ms). */
    val at: Long,
)

@Serializable
data class AlarmsReportResult(val ok: Boolean = true, val used: List<String> = emptyList())

@Serializable
data class AlarmsCancelResult(val ok: Boolean = true, val text: String = "")

/** ADDITIVE (1.8): a calendar alert core will deliver (calendar.alerts / calendar.updated), for backup alarms. */
@Serializable
data class CalendarAlert(
    /** Run key, "cal:…~<dueAt>", the same as the notify runKeys core sends for it. */
    val key: String,
    val id: String = "",
    val dueAt: Long = 0,
    val title: String = "",
    val body: String = "",
    val eventId: String = "",
    val eventStart: Long = 0,
)

/** ADDITIVE (1.8): calendar.updated. */
@Serializable
data class CalendarUpdated(val alerts: List<CalendarAlert> = emptyList())

@Serializable
data class UpdateCheckResult(val update: DeviceUpdate? = null)

object Events {
    const val MESSAGE_CREATED = "message.created"
    const val MESSAGE_DELTA = "message.delta"
    const val MESSAGE_DONE = "message.done"
    const val TOOL_UPDATE = "tool.update"
    const val CONFIRM_REQUEST = "confirm.request"
    const val CONFIRM_RESOLVED = "confirm.resolved"
    const val CONVERSATION_UPDATED = "conversation.updated"
    const val CONVERSATION_DELETED = "conversation.deleted"
    const val VOICE_STATE = "voice.state"
    const val SETTINGS_UPDATED = "settings.updated"
    const val NOTIFY = "notify"
    const val TTS_CHUNK = "tts.chunk"
    // ADDITIVE (1.3)
    const val MESSAGES_REMOVED = "messages.removed"
    const val MESSAGE_UPDATED = "message.updated"
    const val TIMERS_UPDATED = "timers.updated"
    // ADDITIVE: this phone's event-automation place fences, the whole list (same shape as the RPC's answer).
    const val AUTOMATIONS_PLACES = "automations.places"
    // ADDITIVE (1.7)
    const val LISTS_UPDATED = "lists.updated"
    // ADDITIVE (1.8): Argus's calendar or a linked one changed; carries the pending alerts.
    const val CALENDAR_UPDATED = "calendar.updated"
    // ADDITIVE (1.9): the parking spot was saved or cleared (null = none).
    const val PARKING_UPDATED = "parking.updated"
    // ADDITIVE (1.5): a chat's waiting messages changed (the full list; empty = nothing waiting).
    const val CHAT_QUEUE = "chat.queue"
    // ADDITIVE (1.14): Argus using the PC's screen (sent to phones since 1.15).
    const val COMPUTER_STATE = "computer.state"
    // ADDITIVE (1.19): a browser job on the PC started, took a step or ended (null).
    const val BROWSER_JOB = "browser.job"
}

object Methods {
    const val CHAT_SEND = "chat.send"
    const val CHAT_CANCEL = "chat.cancel"
    // ADDITIVE (1.5): messages waiting behind a reply that's still running.
    const val CHAT_QUEUE = "chat.queue"
    const val CHAT_QUEUE_REMOVE = "chat.queueRemove"
    // ADDITIVE (1.19.1): send a message restored from a backup (QueuedMessage.restored). An older PC never sends one.
    const val CHAT_QUEUE_RELEASE = "chat.queueRelease"
    const val CONVERSATIONS_LIST = "conversations.list"
    const val CONVERSATIONS_GET = "conversations.get"
    const val CONVERSATIONS_DELETE = "conversations.delete"
    const val CONVERSATIONS_RENAME = "conversations.rename"
    const val CONFIRM_RESPOND = "confirm.respond"
    const val PROVIDERS_LIST = "providers.list"
    const val VOICE_SPEAK = "voice.speak"
    const val CONVERSATIONS_SETTLE = "conversations.settle"
    // ADDITIVE (1.3)
    const val CHAT_RETRY = "chat.retry"
    // ADDITIVE (1.5)
    const val CONVERSATIONS_SET_MODEL = "conversations.setModel"
    const val CONVERSATIONS_SEARCH = "conversations.search"
    // ADDITIVE (1.14): stop Argus using the PC's screen (any client); its state (phones may ask since 1.15).
    const val COMPUTER_STOP = "computer.stop"
    const val COMPUTER_STATE = "computer.state"
    // ADDITIVE (1.19): the browser job running on the PC, and Stop for it (any client).
    const val BROWSER_JOB = "browser.job"
    const val BROWSER_STOP = "browser.stop"

    const val TIMERS_LIST = "timers.list"
    const val TIMERS_CANCEL = "timers.cancel"
    const val TIMERS_SNOOZE = "timers.snooze"
    /** ADDITIVE (1.16): a reminder that went off was seen (calls off the call that would follow). */
    const val TIMERS_ACK = "timers.ack"
    // ADDITIVE (1.6): skip one run of a repeating item (a one-off is cancelled).
    const val TIMERS_SKIP = "timers.skip"
    // Pausing a scheduled call (`paused: true`).
    const val TIMERS_UPDATE = "timers.update"
    // ADDITIVE (1.7): runs this phone showed itself while the PC was out of reach.
    const val TIMERS_DELIVERED = "timers.delivered"
    const val BRIEFING_RUN = "briefing.run"
    // ADDITIVE (1.7): quick-capture lists.
    const val LISTS_LIST = "lists.list"
    const val LISTS_UPDATE = "lists.update"
    const val LISTS_ADD = "lists.add"
    const val LISTS_REMOVE = "lists.remove"
    const val CALENDAR_EVENTS = "calendar.events"
    // ADDITIVE (1.8): Argus's own calendar.
    const val CALENDAR_CREATE = "calendar.create"
    const val CALENDAR_UPDATE = "calendar.update"
    const val CALENDAR_DELETE = "calendar.delete"
    const val CALENDAR_ALERTS = "calendar.alerts"
    const val TIMERS_CREATE = "timers.create"
    // ADDITIVE (1.3.3)
    const val UPDATE_CHECK = "update.check"
    const val SETTINGS_SET = "settings.set"
    // ADDITIVE: new notifications / dismissals / Do Not Disturb for the notice engine.
    const val NOTICES_PHONE = "notices.phone"
    // ADDITIVE (money): card and bank alerts for the PC's ledger, only while Settings.money.phoneIntake is on.
    const val MONEY_PHONE = "money.phone"
    // ADDITIVE (1.9): place reminders and the parking spot.
    const val TIMERS_PLACE_FIRED = "timers.placeFired"
    // ADDITIVE: this phone's active event-automation place fences (TimerInfo, ids "au_"); older cores: Unknown method.
    const val AUTOMATIONS_PLACES = "automations.places"
    const val PARKING_GET = "parking.get"
    const val PARKING_SET = "parking.set"
    // ADDITIVE (alarms on the calendar): alarms/timers this phone set while the PC was away; cancelling a phone one.
    const val ALARMS_REPORT = "alarms.report"
    const val ALARMS_CANCEL = "alarms.cancel"
    // ADDITIVE (1.12): which chat this phone shows, or that it is in the background (core then skips other
    // chats' message.delta). Any answer, even "Unknown method" from an older core, also proves the link is alive.
    const val CLIENT_VIEW = "client.view"
    // ADDITIVE (1.15): Proton Pass, read-only here (an older core answers "Unknown method"). vault.setSites,
    // vault.install, vault.signIn and vault.unlock are the desktop's only: never called from the phone.
    const val VAULT_STATUS = "vault.status"
    const val VAULT_RECENT = "vault.recent"
    const val VAULT_LOCK = "vault.lock"
    // ADDITIVE (1.17): the guide (user manual); `{rev}` gets `{rev, unchanged: true}` while it's current.
    const val GUIDE_GET = "guide.get"
}

/** Close codes core uses on /ws. 4401 = bad/revoked token or bad pairing code. */
object CloseCodes {
    const val UNAUTHORIZED = 4401
    /** Remote access was switched off on the PC. */
    const val REMOTE_OFF = 4403
}
