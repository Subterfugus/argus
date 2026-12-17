package dev.jarvis.app.data

import android.content.SharedPreferences
import dev.jarvis.app.net.WireJson
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.KSerializer

/**
 * The server copy and pending edits must always move together. Keep a separate record per pairing.
 * The pre-upgrade key "state" has no provable destination and is never opened for sync. Edits made
 * with no pairing have a local-only namespace, never inherited by the next PC.
 */
internal class PairingQueue<T>(
    private val owner: () -> String?,
    private val read: (String) -> T,
    private val write: (String, T, Boolean) -> Unit,
    private val keys: () -> Set<String>,
) {
    private fun key(id: String?) = "state:${id ?: "local"}"
    private var active = owner()
    private val current = MutableStateFlow(read(key(active)))
    val state = current.asStateFlow()

    @Synchronized
    fun select() {
        val id = owner()
        if (id == active) return
        active = id
        current.value = read(key(id))
    }

    @Synchronized
    fun snapshot(id: String): T? {
        select()
        return current.value.takeIf { id == active }
    }

    /** Other records are only ever read for local review, never merged into a new owner's queue. */
    @Synchronized
    fun held(): Map<String, T> {
        val activeKey = key(owner())
        return keys().filter { it == "state" || (it.startsWith("state:") && it != activeKey) }.associateWith(read)
    }

    @Synchronized
    fun discard(record: String, expected: T, cleared: T) {
        if (record == key(owner()) || read(record) != expected) return
        write(record, cleared, true)
    }

    /** A late reply for A must never apply to B, even when both have the same list or event ids. */
    @Synchronized
    fun update(id: String? = owner(), durable: Boolean = false, change: (T) -> T) {
        select()
        if (active != id) return
        val next = change(current.value)
        if (next == current.value) return
        write(key(id), next, durable)
        current.value = next
    }
}

internal fun <T> pairingQueue(
    sp: SharedPreferences, serializer: KSerializer<T>, empty: T, owner: () -> String?,
): PairingQueue<T> = PairingQueue(
    owner,
    keys = { sp.all.keys },
    read = { key ->
        sp.getString(key, null)?.let { runCatching { WireJson.decodeFromString(serializer, it) }.getOrNull() } ?: empty
    },
    write = { key, value, durable ->
        val editor = sp.edit().putString(key, WireJson.encodeToString(serializer, value))
        if (durable) editor.commit() else editor.apply()
    },
)
