package dev.jarvis.app.reminders

import java.util.UUID
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** One tap, including the first RPC, a possible fallback alarm and any retries after a restart. */
data class SnoozeRequest(val timerId: String, val at: Long, val key: String) {
    fun params(now: Long = System.currentTimeMillis()) = buildJsonObject {
        put("id", timerId)
        put("at", at)
        put("key", key)
        // Only older PCs without absolute deadlines need the remaining minutes.
        put("minutes", ((at - now + 59_999L) / 60_000L).coerceIn(1, 1440))
    }

    companion object {
        fun create(id: String, minutes: Int, at: Long? = null, now: Long = System.currentTimeMillis()): SnoozeRequest {
            val deadline = at ?: now + minutes * 60_000L
            return SnoozeRequest(id, deadline, "phone-${UUID.randomUUID()}~$deadline")
        }
    }
}
