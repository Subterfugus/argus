package dev.jarvis.app.net

import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager

/**
 * Trust exactly one certificate: the desktop's self-signed cert, identified by the
 * SHA-256 of its DER encoding (hex, lowercase, no colons — PairingPayload.fp).
 *
 * When [pinnedFp] is null we are in probe mode (manual pairing without a QR): any leaf is
 * accepted and its fingerprint recorded in [observedFp] so the user can verify it against the
 * PC before any secret is sent; the actual pairing then runs pinned to that fingerprint.
 */
class PinnedTrustManager(private val pinnedFp: String?) : X509TrustManager {
    @Volatile
    var observedFp: String? = null
        private set

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        throw CertificateException("Client certificates are not supported")
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val leaf = chain?.firstOrNull() ?: throw CertificateException("Empty certificate chain")
        val fp = fingerprint(leaf)
        observedFp = fp
        if (pinnedFp != null && !fp.equals(normalizeFp(pinnedFp), ignoreCase = true)) {
            throw CertificateException("Certificate fingerprint mismatch")
        }
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    fun socketFactory(): SSLSocketFactory {
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf(this), SecureRandom())
        return ctx.socketFactory
    }

    companion object {
        fun fingerprint(cert: X509Certificate): String =
            MessageDigest.getInstance("SHA-256").digest(cert.encoded).joinToString("") { "%02x".format(it) }

        fun normalizeFp(fp: String): String = fp.replace(":", "").replace(" ", "").lowercase()

        /** "ab12 cd34 ef56 …" — short, human-comparable form for settings. */
        fun pretty(fp: String, groups: Int = 4): String =
            normalizeFp(fp).chunked(4).take(groups).joinToString(" ")
    }
}

/**
 * The desktop cert is self-signed and usually reached by raw IP (Tailscale 100.x / LAN),
 * so name-based verification is meaningless. Identity is established by the exact
 * fingerprint pin in [PinnedTrustManager]; a handshake can only complete if that pin
 * matched, so accepting the hostname here does not weaken anything.
 */
object PinnedHostnameVerifier : HostnameVerifier {
    override fun verify(hostname: String?, session: javax.net.ssl.SSLSession?): Boolean {
        val leaf = session?.peerCertificates?.firstOrNull() as? X509Certificate ?: return false
        return leaf.publicKey != null
    }
}
