package com.fanqiereader.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class WebActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var session: SessionStore
    private val mode: String by lazy { intent.getStringExtra("mode") ?: "web" }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val net = Executors.newSingleThreadExecutor()
    private var watcher: Runnable? = null
    private var finishing = false

    @SuppressLint("SetTextI18n")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = SessionStore(this)
        val url = intent.getStringExtra("url") ?: "https://fanqienovel.com/"
        val title = intent.getStringExtra("title") ?: getString(R.string.title_comic)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#14171B"))
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.parseColor("#1C2026"))
            gravity = Gravity.CENTER_VERTICAL
            val h = (48 * resources.displayMetrics.density).toInt()
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, h)
            setPadding(16, 0, 12, 0)
        }
        val label = TextView(this).apply {
            text = title
            textSize = 15f
            setTextColor(Color.parseColor("#F2EDE5"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val done = Button(this).apply {
            text = if (mode == "login") "完成登录" else "关闭"
            textSize = 13f
            setTextColor(Color.parseColor("#17120A"))
            setBackgroundColor(Color.parseColor("#E8613C"))
            setPadding(20, 8, 20, 8)
        }
        val close = Button(this).apply {
            text = "×"
            textSize = 18f
            setTextColor(Color.parseColor("#F2EDE5"))
            setBackgroundColor(Color.TRANSPARENT)
        }
        bar.addView(label)
        if (mode == "login") bar.addView(done)
        bar.addView(close)

        webView = WebView(this).apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                userAgentString = "$userAgentString FanqieAndroid/${BuildConfig.VERSION_NAME}"
            }
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
        }

        root.addView(bar)
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
        setCookies(session.cookie())

        done.setOnClickListener {
            if (mode == "login") {
                val cookie = collectLoginCookie()
                if (cookie.isEmpty()) {
                    Toast.makeText(this, "尚未检测到登录态，请先在页面内完成登录", Toast.LENGTH_LONG).show()
                } else finishWithCookie(cookie)
            } else finish()
        }
        close.setOnClickListener { finish() }

        webView.loadUrl(url)

        // 与桌面版一致：检测到真正登录态后自动完成，无需手动点按钮
        if (mode == "login") {
            val task = object : Runnable {
                override fun run() {
                    if (finishing || isFinishing || isDestroyed) return
                    val cookie = collectLoginCookie()
                    if (cookie.isNotEmpty()) finishWithCookie(cookie)
                    else mainHandler.postDelayed(this, 1500)
                }
            }
            watcher = task
            mainHandler.postDelayed(task, 1500)
        }
    }

    /** Android setCookie 一次只能设置一个键值对，必须拆分后逐条写入。 */
    private fun setCookies(raw: String) {
        if (raw.isEmpty()) return
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        for (part in raw.split(";")) {
            val kv = part.trim()
            val idx = kv.indexOf('=')
            if (idx > 0) {
                val name = kv.substring(0, idx).trim()
                val value = kv.substring(idx + 1).trim()
                if (name.isNotEmpty()) {
                    cm.setCookie("https://fanqienovel.com/", "$name=$value")
                }
            }
        }
        cm.flush()
    }

    /** 只认真正的登录态 Cookie（对齐桌面版 host/Program.cs）。 */
    private fun collectLoginCookie(): String {
        val cm = CookieManager.getInstance()
        cm.flush()
        val raw = cm.getCookie("https://fanqienovel.com/").orEmpty()
        val pairs = ArrayList<Pair<String, String>>()
        for (part in raw.split(";")) {
            val kv = part.trim()
            val idx = kv.indexOf('=')
            if (idx > 0) {
                pairs.add(kv.substring(0, idx).trim() to kv.substring(idx + 1).trim())
            }
        }
        val hasLogin = pairs.any { (k, v) ->
            v.isNotEmpty() && (k == "sessionid" || k == "sid_tt" || k == "sid_guard")
        }
        return if (hasLogin) pairs.joinToString("; ") { "${it.first}=${it.second}" } else ""
    }

    private fun finishWithCookie(cookie: String) {
        if (finishing) return
        finishing = true
        watcher?.let { mainHandler.removeCallbacks(it) }
        net.execute {
            var name = ""
            var avatar = ""
            var userId = ""
            try {
                val conn = URL("https://fanqienovel.com/api/user/info").openConnection() as HttpURLConnection
                conn.connectTimeout = 8000
                conn.readTimeout = 10000
                conn.setRequestProperty("User-Agent", webView.settings.userAgentString)
                conn.setRequestProperty("Accept", "application/json")
                conn.setRequestProperty("Cookie", cookie)
                conn.setRequestProperty("Referer", "https://fanqienovel.com/")
                val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                conn.disconnect()
                val json = JSONObject(text)
                if (json.opt("code")?.toString() == "0") {
                    val d = json.optJSONObject("data") ?: JSONObject()
                    val u = d.optJSONObject("user_info") ?: d.optJSONObject("userInfo") ?: d
                    name = listOf("user_name", "name", "screen_name", "nickname")
                        .mapNotNull { u.optString(it, "").takeIf { v -> v.isNotEmpty() } }
                        .firstOrNull().orEmpty()
                    avatar = listOf("user_avatar", "avatar_url", "avatar_uri", "avatar")
                        .mapNotNull { u.optString(it, "").takeIf { v -> v.isNotEmpty() } }
                        .firstOrNull().orEmpty()
                    userId = u.optString("user_id", u.optString("uid", ""))
                }
            } catch (_: Exception) { /* 校验失败仍保存 cookie，由前端 /api/session 兜底 */ }

            runOnUiThread {
                val meta = session.meta()
                session.save(
                    cookie,
                    name.ifEmpty { meta.optString("name") },
                    avatar.ifEmpty { meta.optString("avatar") },
                    userId.ifEmpty { meta.optString("userId") }
                )
                setResult(Activity.RESULT_OK)
                finish()
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        watcher?.let { mainHandler.removeCallbacks(it) }
        net.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }
}
