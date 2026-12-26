package dev.opendot.phone

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.IBinder
import android.util.Log
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection

/**
 * Stays connected to the laptop while the phone is on its Wi-Fi, and turns what the laptop sends
 * into notifications. Away from home it waits quietly and reconnects when the Wi-Fi is back.
 */
class FeedService : Service() {
    @Volatile private var running = false
    @Volatile private var conn: HttpsURLConnection? = null
    @Volatile private var connected = false
    @Volatile private var status = "Connecting to your laptop…"
    private var worker: Thread? = null
    private val wake = LinkedBlockingQueue<Unit>(1) // a nudge to reconnect now

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = retryNow()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Notifier.channels(this)
        val wifi = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build()
        getSystemService(ConnectivityManager::class.java).registerNetworkCallback(wifi, networks)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(Notifier.ONGOING_ID, Notifier.ongoing(this, status), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        if (Store.laptop(this) == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == RETRY) retryNow()
        if (worker?.isAlive != true) {
            running = true
            worker = Thread(::loop, "opendot-feed").apply { start() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks) }
        retryNow()
        super.onDestroy()
    }

    private fun show(text: String) {
        status = text
        Notifier.setOngoing(this, text)
    }

    /** Skip the wait and try again (Wi-Fi came back, or the app was opened). A working connection is kept. */
    private fun retryNow() {
        if (connected && running) return
        conn?.disconnect()
        wake.offer(Unit)
    }

    private fun loop() {
        var pause = 3_000L
        while (running) {
            val laptop = Store.laptop(this) ?: break
            try {
                val c = Pinned.open("${laptop.origin}/api/phone/feed", laptop.pin)
                conn = c
                c.signIn(laptop)
                c.setRequestProperty("Accept", "text/event-stream")
                c.connectTimeout = 8_000
                c.readTimeout = 60_000 // the laptop pings every 20 seconds
                when (val code = c.responseCode) {
                    200 -> {}
                    401 -> {
                        // Removed on the laptop.
                        Store.clear(this)
                        Notifier.showProblem(this, "This phone is no longer paired", "It was removed on your laptop. Open OpenDot to pair it again.")
                        break
                    }
                    else -> throw IllegalStateException("The laptop answered $code")
                }
                connected = true
                show("Connected to your laptop")
                pause = 3_000L
                read(c)
            } catch (e: Exception) {
                if (!running) break
                Log.i("OpenDot", "Feed: ${e.javaClass.simpleName}: ${e.message}")
            } finally {
                connected = false
                conn?.disconnect()
                conn = null
            }
            if (!running) break
            show("Waiting for your laptop. Approvals arrive when you are on its Wi-Fi.")
            wake.poll(pause, TimeUnit.MILLISECONDS)
            pause = (pause * 2).coerceAtMost(60_000L)
        }
        running = false
        stopSelf()
    }

    private fun read(c: HttpsURLConnection) {
        val reader = BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8))
        val data = StringBuilder()
        while (running) {
            val line = reader.readLine() ?: return
            when {
                line.startsWith("data:") -> data.append(line.removePrefix("data:").trimStart())
                line.isEmpty() && data.isNotEmpty() -> {
                    runCatching { handle(JSONObject(data.toString())) }
                    data.setLength(0)
                }
            }
        }
    }

    private fun handle(ev: JSONObject) {
        when (ev.optString("type")) {
            "cards" -> {
                val list = ev.getJSONArray("cards")
                Notifier.syncCards(this, (0 until list.length()).map { Card.from(list.getJSONObject(it)) })
            }
            "card" -> Notifier.showCard(this, Card.from(ev.getJSONObject("card")))
            "card_done" -> Notifier.cancelCard(this, ev.getString("id"))
            "notify" -> Notifier.showUpdate(this, ev.getString("dotId"), ev.optString("title"), ev.optString("body"))
        }
    }

    companion object {
        const val RETRY = "dev.opendot.phone.RETRY"

        fun start(ctx: Context, retry: Boolean = false) {
            if (Store.laptop(ctx) == null || Store.flag(ctx, "stopped")) return
            val i = Intent(ctx, FeedService::class.java)
            if (retry) i.action = RETRY
            runCatching { ctx.startForegroundService(i) }
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, FeedService::class.java))
        }
    }
}
