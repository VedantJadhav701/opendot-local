package dev.opendot.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import org.json.JSONObject

/** A request from a dot that waits for the user. */
data class Card(val id: String, val dotId: String, val dot: String, val kind: String, val title: String, val detail: String?) {
    companion object {
        fun from(o: JSONObject) = Card(
            id = o.getString("id"),
            dotId = o.getString("dotId"),
            dot = o.optString("dot", "A dot"),
            kind = o.optString("kind", "approval"),
            title = o.optString("title", ""),
            detail = if (o.isNull("detail")) null else o.optString("detail"),
        )
    }
}

object Notifier {
    const val APPROVALS = "approvals"
    const val UPDATES = "updates"
    const val CONNECTION = "connection"
    const val ONGOING_ID = 1
    private const val CARD_TAG = "card:"
    private const val CARD_ID = 2

    fun channels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(APPROVALS, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "A dot needs your OK or an answer before it goes on."
        })
        nm.createNotificationChannel(NotificationChannel(UPDATES, "Updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "A dot finished a task or sent you something."
        })
        nm.createNotificationChannel(NotificationChannel(CONNECTION, "Connection to your laptop", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Shown while the app stays connected to your laptop for notifications."
            setShowBadge(false)
        })
    }

    /** Opens the app at a page of the laptop's OpenDot, for example /dots/<id>. */
    fun openApp(ctx: Context, path: String, request: Int): PendingIntent {
        val i = Intent(ctx, MainActivity::class.java).putExtra(MainActivity.EXTRA_PATH, path).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(ctx, request, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun answer(ctx: Context, card: Card, choice: String): PendingIntent {
        val i = Intent(ctx, ActionReceiver::class.java)
            .setAction(ActionReceiver.ANSWER)
            .putExtra(ActionReceiver.EXTRA_ID, card.id)
            .putExtra(ActionReceiver.EXTRA_DOT, card.dotId)
            .putExtra(ActionReceiver.EXTRA_CHOICE, choice)
        return PendingIntent.getBroadcast(ctx, (card.id + choice).hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun ongoing(ctx: Context, text: String): Notification {
        val stop = PendingIntent.getBroadcast(
            ctx, 0, Intent(ctx, ActionReceiver::class.java).setAction(ActionReceiver.STOP), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(ctx, CONNECTION)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("OpenDot")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(openApp(ctx, "/", 0))
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
    }

    fun setOngoing(ctx: Context, text: String) {
        ctx.getSystemService(NotificationManager::class.java).notify(ONGOING_ID, ongoing(ctx, text))
    }

    private fun shownCards(ctx: Context): Set<String> =
        ctx.getSystemService(NotificationManager::class.java).activeNotifications
            .mapNotNull { it.tag }.filter { it.startsWith(CARD_TAG) }.map { it.removePrefix(CARD_TAG) }.toSet()

    fun showCard(ctx: Context, card: Card) {
        val text = card.title.ifBlank { "Open OpenDot to see what it wants." }
        val b = Notification.Builder(ctx, APPROVALS)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("${card.dot} needs you")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(if (card.detail.isNullOrBlank()) text else "$text\n\n${card.detail}"))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(openApp(ctx, "/dots/${card.dotId}", card.id.hashCode()))
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .setGroup(APPROVALS)
        if (card.kind == "approval") {
            b.addAction(Notification.Action.Builder(null, "Approve", answer(ctx, card, "approve")).build())
            b.addAction(Notification.Action.Builder(null, "Decline", answer(ctx, card, "deny")).build())
        } else {
            b.addAction(Notification.Action.Builder(null, "Answer", openApp(ctx, "/dots/${card.dotId}", card.id.hashCode() + 1)).build())
        }
        ctx.getSystemService(NotificationManager::class.java).notify(CARD_TAG + card.id, CARD_ID, b.build())
    }

    fun cancelCard(ctx: Context, id: String) {
        ctx.getSystemService(NotificationManager::class.java).cancel(CARD_TAG + id, CARD_ID)
    }

    /** The laptop's full list of waiting requests: show new ones, drop the ones answered elsewhere. */
    fun syncCards(ctx: Context, cards: List<Card>) {
        val shown = shownCards(ctx)
        val ids = cards.map { it.id }.toSet()
        for (id in shown - ids) cancelCard(ctx, id)
        for (c in cards) if (c.id !in shown) showCard(ctx, c)
    }

    fun showUpdate(ctx: Context, dotId: String, title: String, body: String) {
        val n = Notification.Builder(ctx, UPDATES)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentIntent(openApp(ctx, "/dots/$dotId", dotId.hashCode()))
            .setAutoCancel(true)
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify("update:$dotId", 3, n)
    }

    fun showProblem(ctx: Context, title: String, body: String, path: String = "/") {
        val n = Notification.Builder(ctx, UPDATES)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentIntent(openApp(ctx, path, 1))
            .setAutoCancel(true)
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify("problem", 4, n)
    }
}
