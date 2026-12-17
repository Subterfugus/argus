package dev.jarvis.app.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import dev.jarvis.app.net.ConnectionPolicy
import dev.jarvis.app.net.WakeTarget
import dev.jarvis.app.net.WireJson

/** Everything needed to reconnect to a paired desktop. */
@Serializable
data class Pairing(
    val desktopName: String,
    val hosts: List<String>,
    val port: Int,
    /** SHA-256 of the desktop cert (hex lowercase). */
    val fp: String,
    val token: String,
    val pairedAt: Long,
    /** Host that last worked; tried first next time. */
    val lastHost: String? = null,
    /** The PC's LAN adapters for Wake-on-LAN, from its latest welcome (1.12+). */
    val wake: List<WakeTarget> = emptyList(),
) {
    /** A stable local namespace for this pairing. Never persist a bearer token in an offline queue. */
    @kotlinx.serialization.Transient
    val owner: String = MessageDigest.getInstance("SHA-256")
        .digest("$fp|$token".toByteArray()).joinToString("") { "%02x".format(it) }
}

/**
 * Keystore-backed AES-256-GCM encryption for the long-lived device token and pairing.
 * The key never leaves the Android Keystore (hardware-backed on most phones); ciphertext is
 * kept in a private SharedPreferences file that is excluded from backups.
 */
class SecureStore(context: Context) {
    private val prefs = context.getSharedPreferences("secure", Context.MODE_PRIVATE)
    private val _pairing = MutableStateFlow(loadPairing())
    val pairing: StateFlow<Pairing?> = _pairing.asStateFlow()

    @Synchronized
    fun savePairing(p: Pairing) {
        putEncrypted(KEY_PAIRING, WireJson.encodeToString(Pairing.serializer(), p))
        _pairing.value = p
    }

    /** A late welcome must never overwrite a new pairing or resurrect one that was forgotten. */
    @Synchronized
    fun updateFromWelcome(owner: String, welcome: dev.jarvis.app.net.WelcomeMsg, connectedVia: String) {
        val p = _pairing.value?.takeIf { it.owner == owner } ?: return
        val next = p.copy(
            lastHost = connectedVia,
            desktopName = welcome.desktopName.ifBlank { p.desktopName },
            hosts = ConnectionPolicy.mergeHosts(p.hosts, welcome.hosts.orEmpty(), connectedVia),
            wake = welcome.wake.orEmpty().ifEmpty { p.wake },
        )
        if (next != p) savePairing(next)
    }

    @Synchronized
    fun clearPairing() {
        prefs.edit().remove(KEY_PAIRING).apply()
        _pairing.value = null
    }

    private fun loadPairing(): Pairing? = runCatching {
        getDecrypted(KEY_PAIRING)?.let { WireJson.decodeFromString(Pairing.serializer(), it) }
    }.onFailure { Log.w(TAG, "Stored pairing unreadable; dropping it", it) }.getOrNull()

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun putEncrypted(name: String, plain: String) {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val blob = cipher.iv + ct
        prefs.edit().putString(name, Base64.encodeToString(blob, Base64.NO_WRAP)).apply()
    }

    private fun getDecrypted(name: String): String? {
        val b64 = prefs.getString(name, null) ?: return null
        val blob = Base64.decode(b64, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob, 0, IV_LEN))
        return String(cipher.doFinal(blob, IV_LEN, blob.size - IV_LEN), Charsets.UTF_8)
    }

    private companion object {
        const val TAG = "SecureStore"
        const val ALIAS = "jarvis.secure.v1"
        const val TRANSFORM = "AES/GCM/NoPadding"
        const val IV_LEN = 12
        const val KEY_PAIRING = "pairing"
    }
}
