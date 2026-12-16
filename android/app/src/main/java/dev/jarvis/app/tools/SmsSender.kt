package dev.jarvis.app.tools

import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID

/**
 * Sends a text with SmsManager and waits for the network's answer for every part, so Argus only
 * says "Sent" when the phone actually sent it (no signal, airplane mode or a refused number come
 * back as a failure instead of a cheerful "Sent").
 */
object SmsSender {
    private const val ACTION = "dev.jarvis.app.SMS_SENT"
    private const val WAIT_MS = 30_000L

    sealed interface Result {
        data object Sent : Result
        /** Handed to the phone, but the network hasn't answered yet (it may still go through). */
        data object Pending : Result
        data class Failed(val why: String) : Result
    }

    @SuppressLint("MissingPermission")
    suspend fun send(ctx: Context, number: String, message: String): Result {
        val sms = runCatching { ctx.getSystemService(SmsManager::class.java) }.getOrNull()
            ?: return Result.Failed("this phone can't send texts")
        val parts = sms.divideMessage(message)
        if (parts.isEmpty()) return Result.Failed("the message is empty")

        val id = UUID.randomUUID().toString()
        val codes = Channel<Int>(parts.size)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (i.data?.schemeSpecificPart?.startsWith(id) == true) codes.trySend(resultCode)
            }
        }
        val filter = IntentFilter(ACTION).apply { addDataScheme("jarvis-sms") }
        ContextCompat.registerReceiver(ctx, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            val sent = ArrayList<PendingIntent>(parts.size)
            parts.indices.forEach { n ->
                val intent = Intent(ACTION, Uri.fromParts("jarvis-sms", "$id/$n", null)).setPackage(ctx.packageName)
                sent += PendingIntent.getBroadcast(ctx, n, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT)
            }
            runCatching {
                if (parts.size > 1) sms.sendMultipartTextMessage(number, null, parts, sent, null)
                else sms.sendTextMessage(number, null, parts[0], sent[0], null)
            }.onFailure { return Result.Failed(it.message?.takeIf { m -> m.isNotBlank() } ?: "Android refused it") }

            return withTimeoutOrNull(WAIT_MS) {
                repeat(parts.size) {
                    val code = codes.receive()
                    if (code != Activity.RESULT_OK) return@withTimeoutOrNull Result.Failed(explain(code))
                }
                Result.Sent
            } ?: Result.Pending
        } finally {
            runCatching { ctx.unregisterReceiver(receiver) }
            codes.close()
        }
    }

    private fun explain(code: Int): String = when (code) {
        SmsManager.RESULT_ERROR_RADIO_OFF -> "the phone's mobile network is off (airplane mode?)"
        SmsManager.RESULT_ERROR_NO_SERVICE, SmsManager.RESULT_RADIO_NOT_AVAILABLE -> "the phone has no mobile signal right now"
        SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "Android's limit on texts sent by apps was reached; try again in a while"
        SmsManager.RESULT_ERROR_SHORT_CODE_NOT_ALLOWED, SmsManager.RESULT_ERROR_SHORT_CODE_NEVER_ALLOWED ->
            "Android doesn't let apps text short numbers like this one"
        SmsManager.RESULT_INVALID_SMS_FORMAT, SmsManager.RESULT_INVALID_ARGUMENTS -> "the number or message isn't valid"
        else -> "the network didn't accept it (error $code)"
    }
}
