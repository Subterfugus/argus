package dev.jarvis.app.net

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

/**
 * How long the phone lets a tool the PC asked for run before it answers for it. The PC waits a little longer
 * than its own budget (core/src/tools/runner.ts phoneInvokeTimeoutMs: phone_shell gets its timeout_seconds + 10 s),
 * so the phone's own cut-off is only a backstop and never ends a command the PC is still waiting on.
 */
object ToolTimeouts {
    /** Every tool but phone_shell (the PC waits 25 s for these). */
    const val DEFAULT_MS = 45_000L

    /** phone_shell: the command's own limit (Shell.DEFAULT_TIMEOUT_S / MAX_TIMEOUT_S) plus this. */
    const val SHELL_SLACK_MS = 15_000L
    private const val SHELL_DEFAULT_S = 20
    private const val SHELL_MAX_S = 120

    fun forInvoke(name: String, args: JsonObject): Long {
        if (name != "phone_shell") return DEFAULT_MS
        val raw = (args["timeout_seconds"] as? JsonPrimitive)?.let { it.doubleOrNull ?: it.content.toDoubleOrNull() }
        val s = raw?.takeIf { it.isFinite() && it >= 1 }?.toInt()?.coerceIn(1, SHELL_MAX_S) ?: SHELL_DEFAULT_S
        return s * 1000L + SHELL_SLACK_MS
    }

    /** The result sent when the phone stopped waiting: whatever it was doing may not have stopped with it. */
    fun timedOut(name: String, ms: Long): String {
        val secs = ms / 1000
        return if (name == "phone_shell") {
            "The phone stopped waiting after $secs s. The command may still be running on the phone."
        } else {
            "The phone stopped waiting after $secs s. It may still finish (or have done) this."
        }
    }
}
