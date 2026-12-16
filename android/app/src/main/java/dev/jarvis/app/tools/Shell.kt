package dev.jarvis.app.tools

import android.content.Context
import java.io.File
import java.io.InputStream
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext

/**
 * `phone_shell`: runs `sh -c <command>` as the Argus app's own Linux user (no root, no adb-shell
 * privileges), the phone-side counterpart of the PC's run_powershell. Output (stdout+stderr merged)
 * is tail-kept to [OUT_MAX] characters; the whole process tree is killed on timeout or cancellation.
 */
object Shell {
    const val OUT_MAX = 8000
    const val DEFAULT_TIMEOUT_S = 20
    const val MAX_TIMEOUT_S = 120

    private const val SH = "/system/bin/sh"
    private const val PID_MARK = "__JARVIS_PID__:"
    private const val RAW_TAIL = 64 * 1024

    suspend fun run(ctx: Context, command: String, timeoutSeconds: Int?, cwd: String?): ToolOutcome = withContext(Dispatchers.IO) {
        val timeout = (timeoutSeconds ?: DEFAULT_TIMEOUT_S).coerceIn(1, MAX_TIMEOUT_S)
        val home = ctx.filesDir
        val dir = when {
            cwd.isNullOrBlank() -> home
            cwd.startsWith("/") -> File(cwd)
            cwd == "~" -> home
            cwd.startsWith("~/") -> File(home, cwd.removePrefix("~/"))
            else -> File(home, cwd)
        }
        if (!dir.isDirectory) return@withContext ToolOutcome(false, "Working directory ${dir.path} doesn't exist or isn't readable by Argus.")

        // The wrapper prints its PID, then exec()s the user's command in the same process, so we can
        // later kill it and all of its children (`sh -c` may fork pipelines / background jobs).
        val pb = ProcessBuilder(SH, "-c", "echo $PID_MARK\$\$; exec $SH -c \"\$0\"", command)
            .directory(dir)
            .redirectErrorStream(true)
        pb.environment().apply {
            put("HOME", home.path)
            put("TMPDIR", ctx.cacheDir.path)
        }
        val t0 = System.nanoTime()
        val proc = try {
            pb.start()
        } catch (e: Exception) {
            return@withContext ToolOutcome(false, "Couldn't start the shell: ${e.message}")
        }
        runCatching { proc.outputStream.close() } // stdin = EOF, so interactive commands don't hang

        val tail = TailBuffer(RAW_TAIL)
        val pidRef = AtomicReference<Int?>(null)
        val reader = thread(name = "phone_shell-out", isDaemon = true) {
            pidRef.set(readPidLine(proc.inputStream))
            runCatching {
                val buf = ByteArray(8192)
                while (true) {
                    val n = proc.inputStream.read(buf)
                    if (n < 0) break
                    tail.write(buf, n)
                }
            }
        }

        var finished = false
        var cancelled = false
        try {
            finished = runInterruptible { proc.waitFor(timeout.toLong(), TimeUnit.SECONDS) }
        } catch (e: Throwable) {
            cancelled = true
            throw e
        } finally {
            if (!finished) killTree(pidRef.get(), proc)
            reader.join(if (finished) 2_000 else 1_000)
            if (reader.isAlive) runCatching { proc.inputStream.close() } // a backgrounded child still holds the pipe
            if (cancelled) runCatching { proc.destroyForcibly() }
        }

        val secs = "%.1f".format(java.util.Locale.US, (System.nanoTime() - t0) / 1e9)
        val (text, truncated) = tail.text(OUT_MAX)
        val out = text.replace("\r\n", "\n").trimEnd()
        val header = if (finished) {
            val code = proc.exitValue()
            "Exit code $code after $secs s (working dir ${dir.path})."
        } else {
            "Killed after $timeout s timeout (working dir ${dir.path})."
        }
        val body = when {
            out.isEmpty() -> "(no output)"
            truncated -> "…(earlier output truncated)\n$out"
            else -> out
        }
        ToolOutcome(finished && proc.exitValue() == 0, "$header\n$body")
    }

    /** Reads the wrapper's "PID" line byte-by-byte (so nothing after it is consumed). */
    private fun readPidLine(input: InputStream): Int? {
        val sb = StringBuilder()
        while (sb.length < 64) {
            val b = runCatching { input.read() }.getOrDefault(-1)
            if (b < 0 || b == '\n'.code) break
            sb.append(b.toChar())
        }
        return sb.toString().removePrefix(PID_MARK).trim().toIntOrNull()
    }

    private fun killTree(pid: Int?, proc: Process) {
        if (pid != null && pid > 1) {
            // Kill descendants first (children may otherwise be reparented and keep running).
            val script = "k(){ for c in \$(pgrep -P \$1 2>/dev/null); do k \$c; done; kill -9 \$1 2>/dev/null; }; k $pid"
            runCatching {
                val killer = ProcessBuilder(SH, "-c", script).redirectErrorStream(true).start()
                killer.outputStream.close()
                killer.waitFor(3, TimeUnit.SECONDS)
                killer.destroyForcibly()
            }
        }
        runCatching { proc.destroyForcibly() }
    }

    /** Keeps only the last [cap] bytes written. */
    private class TailBuffer(private val cap: Int) {
        private val buf = ByteArray(cap)
        private var start = 0
        private var len = 0
        private var dropped = false

        @Synchronized
        fun write(src: ByteArray, n: Int) {
            for (i in 0 until n) {
                if (len < cap) {
                    buf[(start + len) % cap] = src[i]
                    len++
                } else {
                    buf[start] = src[i]
                    start = (start + 1) % cap
                    dropped = true
                }
            }
        }

        @Synchronized
        fun text(maxChars: Int): Pair<String, Boolean> {
            val bytes = ByteArray(len) { buf[(start + it) % cap] }
            val s = String(bytes, Charsets.UTF_8)
            return if (s.length > maxChars) s.takeLast(maxChars) to true else s to dropped
        }
    }
}
