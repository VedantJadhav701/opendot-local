package dev.opendot.phone

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

/** Approve / Decline buttons on a notification, and Stop on the connection notification. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.action) {
            STOP -> {
                Store.setFlag(ctx, "stopped", true)
                FeedService.stop(ctx)
            }
            ANSWER -> {
                val id = intent.getStringExtra(EXTRA_ID) ?: return
                val choice = intent.getStringExtra(EXTRA_CHOICE) ?: return
                val dotId = intent.getStringExtra(EXTRA_DOT) ?: ""
                val laptop = Store.laptop(ctx) ?: return
                Notifier.cancelCard(ctx, id)
                val done = goAsync()
                Thread {
                    try {
                        send(laptop, id, choice)
                    } catch (e: Exception) {
                        val path = if (dotId.isEmpty()) "/" else "/dots/$dotId"
                        Notifier.showProblem(ctx, "Your answer did not reach the laptop", "${explain(e)} Tap to answer in the app.", path)
                    } finally {
                        done.finish()
                    }
                }.start()
            }
        }
    }

    private fun send(laptop: Laptop, id: String, choice: String) {
        val c = Pinned.open("${laptop.origin}/api/phone/card", laptop.pin)
        try {
            c.signIn(laptop)
            c.connectTimeout = 8_000
            c.readTimeout = 15_000
            c.requestMethod = "POST"
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            c.outputStream.use { it.write(JSONObject().put("id", id).put("choice", choice).toString().toByteArray()) }
            val status = c.responseCode
            if (status !in 200..299) {
                val msg = runCatching { JSONObject(c.errorStream.bufferedReader().readText()).optString("error") }.getOrNull()
                throw PairingFailed(msg?.ifBlank { null } ?: "The laptop answered $status.")
            }
        } finally {
            c.disconnect()
        }
    }

    companion object {
        const val ANSWER = "dev.opendot.phone.ANSWER"
        const val STOP = "dev.opendot.phone.STOP"
        const val EXTRA_ID = "id"
        const val EXTRA_DOT = "dot"
        const val EXTRA_CHOICE = "choice"
    }
}

/** Reconnect after the phone restarts or the app is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) FeedService.start(ctx)
    }
}
