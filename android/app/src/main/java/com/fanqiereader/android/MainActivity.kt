package com.fanqiereader.android

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.Toast
import android.os.Looper
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.util.Locale

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var bridge: NativeBridge
    private lateinit var engine: EngineBridge
    private lateinit var session: SessionStore
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var lastBackAt = 0L

    private val loginLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        if (r.resultCode == Activity.RESULT_OK) {
            syncCookiesToWebView()
            evalJs("window.__onLogin && window.__onLogin()")
        }
    }
    private val comicLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        if (r.resultCode == Activity.RESULT_OK) syncCookiesToWebView()
    }
    private val pickOpenLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val uri = r.data?.data ?: return@registerForActivityResult
        val cap = bridge.issueCap(uri, "import").toString()
        evalJs("window.__onPickOpen && window.__onPickOpen(${JSONObject.quote(uri.toString())},$cap)")
    }
    private val pickSaveLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val uri = r.data?.data ?: return@registerForActivityResult
        val cap = bridge.issueCap(uri, "cover").toString()
        evalJs("window.__onPickSave && window.__onPickSave(${JSONObject.quote(uri.toString())},$cap)")
    }
    private val pickDirLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val uri = r.data?.data ?: return@registerForActivityResult
        // 取得持久读取权限，后续导出可写入该目录
        try {
            contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
        } catch (_: Exception) { /* 部分系统不支持持久授权 */ }
        evalJs("window.__onPickDir && window.__onPickDir(${JSONObject.quote(uri.toString())})")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = SessionStore(this)
        engine = EngineBridge(this)
        bridge = NativeBridge(this, this, session, engine)

        webView = WebView(this).apply {
            setBackgroundColor(0xFF14171B.toInt())
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                javaScriptCanOpenWindowsAutomatically = true
                // 需要加载 file:///android_asset/ui/index.html；
                // allowFileAccessFromFileURLs / allowUniversalAccessFromFileURLs 保持默认 false，
                // 页面 JS 不能借 file:// 读取本地文件，所有文件能力均经原生桥并限定在应用私有目录
                allowFileAccess = true
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                mediaPlaybackRequiresUserGesture = false
                userAgentString = "$userAgentString FanqieAndroid/${BuildConfig.VERSION_NAME}"
                // 按 viewport meta 的 width=device-width 布局，锁定文本缩放，
                // 避免高 DPI 手机的系统显示/字体放大把 CSS 布局撑出屏幕
                useWideViewPort = true
                loadWithOverviewMode = false
                textZoom = 100
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
            }
            addJavascriptInterface(bridge, "FQNative")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                    if (url == null) return false
                    if (url.startsWith("file:///android_asset/")) return false
                    if (url.startsWith("https://") || url.startsWith("http://")) {
                        openWeb(url, "网页浏览", false)
                        return true
                    }
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: android.webkit.ConsoleMessage?): Boolean {
                    Log.d("FanqieWeb", "${m?.message()} @ ${m?.lineNumber()}")
                    return true
                }
                override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("提示")
                        .setMessage(message ?: "")
                        .setPositiveButton("确定") { _, _ -> result?.confirm() }
                        .setOnCancelListener { result?.cancel() }
                        .show()
                    return true
                }
                override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("确认")
                        .setMessage(message ?: "")
                        .setPositiveButton("确定") { _, _ -> result?.confirm() }
                        .setNegativeButton("取消") { _, _ -> result?.cancel() }
                        .setOnCancelListener { result?.cancel() }
                        .show()
                    return true
                }
                override fun onJsPrompt(view: WebView?, url: String?, message: String?, defaultValue: String?, result: JsPromptResult?): Boolean {
                    val input = EditText(this@MainActivity).apply { setText(defaultValue ?: "") }
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("输入")
                        .setMessage(message ?: "")
                        .setView(input)
                        .setPositiveButton("确定") { _, _ -> result?.confirm(input.text.toString()) }
                        .setNegativeButton("取消") { _, _ -> result?.cancel() }
                        .setOnCancelListener { result?.cancel() }
                        .show()
                    return true
                }
            }
        }
        setContentView(webView)
        syncCookiesToWebView()
        initTts()
        webView.loadUrl("file:///android_asset/ui/index.html")
    }

    private fun syncCookiesToWebView() {
        val cookie = session.cookie()
        if (cookie.isEmpty()) return
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        for (part in cookie.split(";")) {
            val kv = part.trim()
            val idx = kv.indexOf('=')
            if (idx > 0) {
                val name = kv.substring(0, idx).trim()
                val value = kv.substring(idx + 1).trim()
                if (name.isNotEmpty()) cm.setCookie("https://fanqienovel.com/", "$name=$value")
            }
        }
        cm.flush()
    }

    private fun initTts() {
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                val res = tts?.setLanguage(Locale.CHINESE)
                ttsReady = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        runOnUiThread { evalJs("window.__onTtsDone && window.__onTtsDone()") }
                    }
                    override fun onError(utteranceId: String?) {
                        runOnUiThread { evalJs("window.__onTtsError && window.__onTtsError('tts')") }
                    }
                })
                if (!ttsReady) evalJs("window.__onTtsError && window.__onTtsError('no-voice')")
            } else {
                ttsReady = false
                evalJs("window.__onTtsError && window.__onTtsError('no-voice')")
            }
        }
    }

    fun evalJs(script: String) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            runOnUiThread { evalJs(script) }
            return
        }
        try { webView.evaluateJavascript(script, null) } catch (e: Exception) { Log.w("FanqieWeb", e.message ?: "") }
    }

    fun setStatusBarHex(hex: String) {
        try {
            val c = android.graphics.Color.parseColor(hex)
            window.statusBarColor = c
            window.navigationBarColor = c
        } catch (_: Exception) { /* ignore */ }
    }

    fun handleBridgeMessage(msg: String) {
        // @JavascriptInterface 运行在 WebView 桥线程，ActivityResultLauncher / Toast / WebView 必须切主线程
        if (Looper.myLooper() != Looper.getMainLooper()) {
            runOnUiThread { handleBridgeMessage(msg) }
            return
        }
        val parts = msg.split("|", limit = 3)
        when (parts[0]) {
            "speak" -> {
                if (parts.size < 3) return
                val rate = parts[1].toFloatOrNull()?.coerceIn(0.5f, 2.0f) ?: 1.0f
                if (ttsReady && tts != null) {
                    tts?.setSpeechRate(rate)
                    val r = tts?.speak(parts[2], TextToSpeech.QUEUE_FLUSH, null, "fq-read")
                    if (r != TextToSpeech.SUCCESS) evalJs("window.__onTtsError && window.__onTtsError('tts')")
                } else {
                    evalJs("window.__onTtsError && window.__onTtsError('no-voice')")
                }
            }
            "stop" -> tts?.stop()
            "login" -> {
                val intent = Intent(this, WebActivity::class.java).putExtra("mode", "login")
                loginLauncher.launch(intent)
            }
            "opencomic" -> {
                val id = parts.getOrNull(1).orEmpty()
                val url = if (id.length >= 8 && id.all { it.isDigit() }) {
                    "https://fanqienovel.com/reader/$id"
                } else "https://fanqienovel.com/"
                openWeb(url, getString(R.string.title_comic), true)
            }
            "picksave" -> {
                val name = parts.getOrNull(1)?.ifEmpty { "cover.jpg" } ?: "cover.jpg"
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "image/jpeg"
                    putExtra(Intent.EXTRA_TITLE, name)
                }
                safeLaunch(pickSaveLauncher, intent)
            }
            "pickopen" -> {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("text/plain", "application/epub+zip", "application/octet-stream"))
                }
                safeLaunch(pickOpenLauncher, intent)
            }
            "pickdir" -> {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                safeLaunch(pickDirLauncher, intent)
            }
            "checkupdate" -> {
                Toast.makeText(this, "安卓端请从 GitHub Releases 获取新版本", Toast.LENGTH_LONG).show()
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://github.com/SouthernPoleStar/Fanqie/releases")))
                } catch (_: Exception) { /* ignore */ }
            }
            "chrome" -> setStatusBarHex(parts.getOrNull(1) ?: "#14171B")
            "win", "drag" -> { /* 桌面窗口专有消息，移动端忽略 */ }
        }
    }

    private fun openWeb(url: String, title: String, forResult: Boolean) {
        val intent = Intent(this, WebActivity::class.java)
            .putExtra("mode", if (forResult) "comic" else "web")
            .putExtra("url", url)
            .putExtra("title", title)
        if (forResult) comicLauncher.launch(intent)
        else safeLaunch(comicLauncher, intent)
    }

    private fun safeLaunch(
        launcher: androidx.activity.result.ActivityResultLauncher<Intent>,
        intent: Intent
    ) {
        try { launcher.launch(intent) }
        catch (e: ActivityNotFoundException) { Toast.makeText(this, "没有可用的系统应用", Toast.LENGTH_SHORT).show() }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack() && !webView.url.orEmpty().endsWith("ui/index.html")) {
            webView.goBack()
            return
        }
        val now = System.currentTimeMillis()
        if (now - lastBackAt > 2000) {
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show()
            lastBackAt = now
        } else super.onBackPressed()
    }

    override fun onDestroy() {
        try { tts?.stop(); tts?.shutdown() } catch (_: Exception) { /* ignore */ }
        webView.destroy()
        super.onDestroy()
    }
}
