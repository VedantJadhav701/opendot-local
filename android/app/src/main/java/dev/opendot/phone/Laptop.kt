package dev.opendot.phone

import android.content.Context
import android.net.Uri
import android.util.Base64
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

/** The paired laptop: where it is, the key it proved it has (pin), and this phone's sign-in token. */
data class Laptop(val origin: String, val pin: String, val token: String)

object Store {
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("opendot", Context.MODE_PRIVATE)

    fun laptop(ctx: Context): Laptop? {
        val p = prefs(ctx)
        val origin = p.getString("origin", null) ?: return null
        val pin = p.getString("pin", null) ?: return null
        val token = p.getString("token", null) ?: return null
        return Laptop(origin, pin, token)
    }

    fun save(ctx: Context, l: Laptop) {
        prefs(ctx).edit().putString("origin", l.origin).putString("pin", l.pin).putString("token", l.token).apply()
    }

    fun clear(ctx: Context) {
        prefs(ctx).edit().remove("origin").remove("pin").remove("token").apply()
    }

    fun flag(ctx: Context, name: String): Boolean = prefs(ctx).getBoolean(name, false)
    fun setFlag(ctx: Context, name: String, on: Boolean) = prefs(ctx).edit().putBoolean(name, on).apply()
}

/** Connections that trust exactly one public key: the laptop's. No certificate authority is involved. */
object Pinned {
    fun pinOf(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
        return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    }

    fun open(url: String, pin: String): HttpsURLConnection {
        val trust = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("Not used")
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                if (chain.isEmpty() || pinOf(chain[0]) != pin) throw CertificateException("This is not your laptop")
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val conn = URL(url).openConnection() as HttpsURLConnection
        conn.sslSocketFactory = tls.socketFactory
        // The address is checked by the pin above: only the laptop holds that key.
        conn.hostnameVerifier = HostnameVerifier { _, _ -> true }
        conn.instanceFollowRedirects = false
        conn.useCaches = false
        conn.setRequestProperty("User-Agent", USER_AGENT)
        return conn
    }

    const val USER_AGENT = "Mozilla/5.0 (Linux; Android) Mobile OpenDotApp/0.3"
}

/** What the laptop's pairing QR code holds: https://<address>:<port>/pair?code=…&pin=… */
data class PairingLink(val origin: String, val code: String, val pin: String) {
    companion object {
        fun parse(text: String?): PairingLink? {
            val uri = runCatching { Uri.parse(text?.trim() ?: return null) }.getOrNull() ?: return null
            if (uri.scheme != "https" || uri.path != "/pair" || uri.host.isNullOrEmpty()) return null
            val code = uri.getQueryParameter("code") ?: return null
            val pin = uri.getQueryParameter("pin") ?: return null
            val port = if (uri.port > 0) ":${uri.port}" else ""
            return PairingLink("https://${uri.host}$port", code, pin)
        }
    }
}

class PairingFailed(message: String) : Exception(message)

/** Exchanges the one-time code for this phone's own token. Blocking: call off the main thread. */
fun pair(link: PairingLink): Laptop {
    val conn = Pinned.open("${link.origin}/pair?code=${Uri.encode(link.code)}", link.pin)
    try {
        conn.connectTimeout = 10_000
        conn.readTimeout = 15_000
        val status = conn.responseCode
        if (status == 403) throw PairingFailed("This code was already used or is too old. On your laptop, make a new one and scan it again.")
        if (status != 302) throw PairingFailed("Your laptop answered in an unexpected way ($status). Update OpenDot on the laptop and try again.")
        val token = conn.headerFields.entries
            .filter { it.key.equals("Set-Cookie", ignoreCase = true) }
            .flatMap { it.value }
            .firstNotNullOfOrNull { Regex("""od_device=([^;]+)""").find(it)?.groupValues?.get(1) }
            ?: throw PairingFailed("Your laptop did not send a sign-in. Update OpenDot on the laptop and try again.")
        return Laptop(link.origin, link.pin, token)
    } catch (e: IOException) {
        throw PairingFailed(explain(e))
    } finally {
        conn.disconnect()
    }
}

fun explain(e: Throwable): String = when {
    e is PairingFailed -> e.message ?: "Pairing failed."
    e is SSLException && e.cause is CertificateException || e.cause?.cause is CertificateException ->
        "Something answered at that address, but it is not your laptop. Check you are on your own Wi-Fi."
    e is SSLException -> "A secure connection to your laptop could not be made."
    e is ConnectException || e is SocketTimeoutException || e is UnknownHostException ->
        "Can't reach your laptop. Is this phone on the same Wi-Fi, and is OpenDot open on the laptop with phone access on?"
    else -> e.message ?: e.javaClass.simpleName
}

fun HttpURLConnection.signIn(l: Laptop) = setRequestProperty("Cookie", "od_device=${l.token}")
