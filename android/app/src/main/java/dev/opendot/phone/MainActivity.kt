package dev.opendot.phone

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/**
 * The OpenDot app on the phone: pair once by scanning the laptop's QR code, then use the laptop's
 * OpenDot over the Wi-Fi. The page is the laptop's own; this app only makes the connection safe
 * (it trusts the laptop's key and nothing else) and adds notifications.
 */
class MainActivity : Activity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var panel: ScrollView
    private lateinit var heading: TextView
    private lateinit var message: TextView
    private lateinit var busy: ProgressBar
    private lateinit var buttons: LinearLayout
    private var upload: ValueCallback<Array<Uri>>? = null
    private var laptop: Laptop? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Notifier.channels(this)
        build()
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        }
        laptop = Store.laptop(this)
        if (laptop == null) showPairing(null) else openLaptop(intent?.getStringExtra(EXTRA_PATH) ?: "/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val path = intent.getStringExtra(EXTRA_PATH) ?: return
        if (laptop != null) openLaptop(path)
    }

    override fun onResume() {
        super.onResume()
        if (laptop != null) {
            Store.setFlag(this, "stopped", false)
            FeedService.start(this, retry = true)
        }
    }

    @Deprecated("Android 12 and older")
    override fun onBackPressed() = back()

    private fun back() {
        if (web.visibility == View.VISIBLE && web.canGoBack()) web.goBack() else moveTaskToBack(true)
    }

    // ---------- layout ----------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    private fun build() {
        root = FrameLayout(this)
        root.setBackgroundColor(Color.parseColor("#FAFAF7"))
        web = WebView(this).apply {
            visibility = View.GONE
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.setSupportZoom(false)
            settings.userAgentString = settings.userAgentString + " OpenDotApp/0.3"
            webViewClient = Client()
            webChromeClient = Chrome()
        }
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(28), dp(72), dp(28), dp(32))
        }
        column.addView(TextView(this).apply {
            text = "OpenDot"
            textSize = 30f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.parseColor("#1D1D1B"))
        })
        heading = TextView(this).apply {
            textSize = 19f
            setTextColor(Color.parseColor("#1D1D1B"))
            setPadding(0, dp(28), 0, dp(8))
        }
        message = TextView(this).apply {
            textSize = 16f
            setLineSpacing(0f, 1.25f)
            setTextColor(Color.parseColor("#55554F"))
        }
        busy = ProgressBar(this).apply { visibility = View.GONE; setPadding(0, dp(20), 0, 0) }
        buttons = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(24), 0, 0) }
        column.addView(heading)
        column.addView(message)
        column.addView(busy)
        column.addView(buttons)
        panel = ScrollView(this).apply { addView(column) }
        root.addView(panel, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        // Keep the page clear of the status bar, the navigation bar and the keyboard.
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(b.left, b.top, b.right, b.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
        setContentView(root)
    }

    private fun button(label: String, primary: Boolean = false, onClick: () -> Unit) {
        buttons.addView(Button(this).apply {
            text = label
            isAllCaps = false
            textSize = 16f
            if (primary) {
                setBackgroundColor(Color.parseColor("#1D1D1B"))
                setTextColor(Color.WHITE)
            }
            setOnClickListener { onClick() }
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52)).apply { bottomMargin = dp(12) })
    }

    private fun showPanel(title: String, text: String) {
        web.visibility = View.GONE
        panel.visibility = View.VISIBLE
        busy.visibility = View.GONE
        heading.text = title
        message.text = text
        buttons.removeAllViews()
    }

    // ---------- pairing ----------

    private fun showPairing(problem: String?) {
        showPanel(
            "Pair with your laptop",
            (problem?.let { "$it\n\n" } ?: "") +
                "On your laptop, open OpenDot → Settings → Phone, turn phone access on and choose “Pair a phone”. Then scan the code it shows.\n\n" +
                "This phone must be on the same Wi-Fi as the laptop.",
        )
        button("Scan the code", primary = true) { scan() }
        button("Paste the link instead") { pasteLink() }
    }

    private fun scan() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { usePairingText(it.rawValue) }
            .addOnFailureListener { showPairing("The scanner could not start (${it.message}). Paste the link instead: on the laptop, copy the link shown under the code.") }
    }

    private fun pasteLink() {
        val field = EditText(this).apply {
            hint = "https://192.168.…/pair?code=…"
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.let { if (PairingLink.parse(it.toString()) != null) setText(it) }
        }
        AlertDialog.Builder(this)
            .setTitle("Pairing link")
            .setView(FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(field) })
            .setPositiveButton("Pair") { _, _ -> usePairingText(field.text.toString()) }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun usePairingText(text: String?) {
        val link = PairingLink.parse(text)
        if (link == null) {
            val old = text?.contains("/pair?code=") == true
            showPairing(
                if (old) "That code is from an older OpenDot on the laptop. Update OpenDot on the laptop, then make a new code."
                else "That is not an OpenDot pairing code.",
            )
            return
        }
        showPanel("Pairing…", "Connecting to ${Uri.parse(link.origin).host}.")
        busy.visibility = View.VISIBLE
        Thread {
            val result = runCatching { pair(link) }
            runOnUiThread {
                result.onSuccess { l ->
                    Store.save(this, l)
                    Store.setFlag(this, "stopped", false)
                    laptop = l
                    openLaptop("/")
                    askForNotifications()
                }.onFailure { showPairing(explain(it)) }
            }
        }.start()
    }

    private fun askForNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFY)
        } else {
            afterNotifications()
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_NOTIFY) afterNotifications()
    }

    private fun afterNotifications() {
        FeedService.start(this)
        // Without this, Android may pause the connection while the screen is off, and approvals arrive late.
        val power = getSystemService(PowerManager::class.java)
        if (!power.isIgnoringBatteryOptimizations(packageName) && !Store.flag(this, "askedBattery")) {
            Store.setFlag(this, "askedBattery", true)
            AlertDialog.Builder(this)
                .setTitle("Get approvals right away")
                .setMessage("To show approvals while your screen is off, OpenDot needs to stay connected to your laptop. Android will ask you to allow it. It only uses the network when on your laptop's Wi-Fi.")
                .setPositiveButton("Continue") { _, _ ->
                    @SuppressLint("BatteryLife")
                    val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
                    runCatching { startActivity(i) }
                }
                .setNegativeButton("Not now", null)
                .show()
        }
    }

    // ---------- the laptop's OpenDot ----------

    private fun openLaptop(path: String) {
        val l = laptop ?: return showPairing(null)
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setCookie(l.origin, "od_device=${l.token}; Path=/; Secure; HttpOnly; Max-Age=34560000")
        cookies.flush()
        panel.visibility = View.GONE
        web.visibility = View.VISIBLE
        val target = l.origin + (if (path.startsWith("/")) path else "/$path")
        web.loadUrl(target)
    }

    private fun showUnreachable(detail: String) {
        val l = laptop ?: return showPairing(null)
        showPanel("Can't reach your laptop", "$detail\n\nLaptop: ${Uri.parse(l.origin).host}")
        button("Try again", primary = true) { openLaptop("/") }
        button("Pair again") { unpair(null) }
    }

    private fun unpair(problem: String?) {
        Store.clear(this)
        laptop = null
        FeedService.stop(this)
        CookieManager.getInstance().removeAllCookies(null)
        web.loadUrl("about:blank")
        web.clearHistory()
        showPairing(problem)
    }

    private inner class Client : WebViewClient() {
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            val cert = error.certificate.x509Certificate
            if (cert != null && laptop != null && Pinned.pinOf(cert) == laptop!!.pin) {
                handler.proceed() // the laptop's own key: this is the laptop
            } else {
                handler.cancel()
                showUnreachable("Something answered at that address, but it is not your laptop. Check you are on your own Wi-Fi.")
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val l = laptop ?: return true
            val url = request.url.toString()
            if (url.startsWith(l.origin + "/") || url == l.origin) return false
            // Links to other websites open in the browser, never inside the app.
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
            return true
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && response.statusCode == 401) {
                runOnUiThread { unpair("This phone was removed on your laptop. Pair it again to use it.") }
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame && error.errorCode != ERROR_FAILED_SSL_HANDSHAKE) {
                runOnUiThread {
                    showUnreachable("Is this phone on the same Wi-Fi as the laptop, and is OpenDot open there with phone access on?")
                }
            }
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            upload?.onReceiveValue(null)
            upload = callback
            return runCatching { startActivityForResult(params.createIntent(), REQUEST_FILE); true }.getOrElse {
                upload = null
                false
            }
        }
    }

    @Deprecated("Simple file picking for the page")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_FILE) {
            upload?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            upload = null
        }
    }

    companion object {
        const val EXTRA_PATH = "path"
        private const val REQUEST_NOTIFY = 1
        private const val REQUEST_FILE = 2
    }
}
