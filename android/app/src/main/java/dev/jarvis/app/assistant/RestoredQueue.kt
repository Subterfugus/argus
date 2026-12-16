package dev.jarvis.app.assistant

import dev.jarvis.app.net.QueuedMessage
import dev.jarvis.app.net.RpcException

/**
 * Messages the PC restored from a backup (`QueuedMessage.restored`, `held` on the wire). They were waiting when the
 * backup was made and may have been sent since, so the PC never sends one by itself: the owner picks Send
 * (chat.queueRelease) or Skip (chat.queueRemove). They aren't "waiting" and don't count in the sending order.
 * Not the phone's own held messages ("Send when PC is back", [HeldMessage]).
 */
object RestoredQueue {
    const val NOTE = "From the backup you restored. It may already have been sent."

    /** What will send by itself, in the PC's order. */
    fun waiting(items: List<QueuedMessage>): List<QueuedMessage> = items.filterNot { it.restored }

    /** What waits for Send or Skip, in the PC's order. */
    fun restored(items: List<QueuedMessage>): List<QueuedMessage> = items.filter { it.restored }

    /** The line under the messages waiting to send; null when none does. */
    fun waitingCaption(items: List<QueuedMessage>): String? = when (waiting(items).size) {
        0 -> null
        1 -> "Sends when Argus finishes"
        else -> "Send in order when Argus finishes"
    }

    /** Send didn't go through: the PC's own words when it refused, else that it couldn't be reached. */
    fun sendFailed(e: Exception): String =
        if (e is RpcException && !e.message.isNullOrBlank()) "Couldn't send it: ${e.message}" else "Couldn't reach your PC to send it."
}
