package com.fanqiereader.android

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import java.util.zip.GZIPInputStream
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * WebView ↔ Android 原生桥。
 * 安全设计对齐桌面版：cookie 加密存储；SAF 选中的路径需要一次性 HMAC 能力令牌
 * 才能被 /api/import 与 /api/book/save-cover 使用；封面下载限制官方 https 域名并校验图片魔数。
 */
class NativeBridge(
    private val activity: MainActivity,
    private val context: Context,
    private val session: SessionStore,
    private val engine: EngineBridge
) {
    private val pool = Executors.newCachedThreadPool()
    private val pickSecret = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
    private val caps = java.util.concurrent.ConcurrentHashMap<String, CapEntry>()

    private data class CapEntry(val uri: Uri, val op: String, val expires: Long, val sig: String)

    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

    fun issueCap(uri: Uri, op: String): JSONObject {
        val nonce = java.util.UUID.randomUUID().toString()
        val expires = System.currentTimeMillis() + 120_000L
        val data = "$nonce|$expires|$op|$uri"
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(pickSecret, "HmacSHA256"))
        val sig = hex(mac.doFinal(data.toByteArray(Charsets.UTF_8)))
        caps[nonce] = CapEntry(uri, op, expires, sig)
        if (caps.size > 1000) caps.clear()
        return JSONObject()
            .put("nonce", nonce)
            .put("expires", expires)
            .put("sig", sig)
    }

    private fun verifyCap(cap: Any?, uriStr: String, op: String): Boolean {
        val obj = try { JSONObject(cap.toString()) } catch (_: Exception) { return false }
        val nonce = obj.optString("nonce", "")
        val expires = obj.optLong("expires", 0L)
        val sig = obj.optString("sig", "")
        val entry = caps.remove(nonce) ?: return false // 一次性使用
        if (entry.expires != expires || entry.op != op || entry.sig != sig) return false
        if (expires < System.currentTimeMillis()) return false
        return entry.uri.toString() == uriStr
    }

    private fun safeFile(path: String): File? {
        val root = context.filesDir.canonicalPath
        val f = File(path).canonicalFile
        return if (f.path.startsWith(root + File.separator) || f.path == root) f else null
    }

    private fun evalJs(script: String) {
        activity.runOnUiThread { activity.evalJs(script) }
    }

    @JavascriptInterface
    fun getDataDir(): String = context.filesDir.absolutePath

    @JavascriptInterface
    fun getAppVersion(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun readAsset(name: String): String {
        if (name.contains("..") || name.startsWith("/")) return ""
        return try {
            context.assets.open(name).bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (_: Exception) { "" }
    }

    @JavascriptInterface
    fun exists(path: String): Boolean = safeFile(path)?.exists() == true

    @JavascriptInterface
    fun readText(path: String): String {
        val f = safeFile(path) ?: return ""
        return try { f.readText(Charsets.UTF_8) } catch (_: Exception) { "" }
    }

    @JavascriptInterface
    fun writeText(path: String, text: String): Boolean {
        val f = safeFile(path) ?: return false
        return try {
            f.parentFile?.mkdirs()
            f.writeText(text, Charsets.UTF_8)
            true
        } catch (_: Exception) { false }
    }

    @JavascriptInterface
    fun writeBytesBase64(path: String, b64: String): Boolean {
        val f = safeFile(path) ?: return false
        return try {
            f.parentFile?.mkdirs()
            f.writeBytes(Base64.decode(b64, Base64.NO_WRAP))
            true
        } catch (_: Exception) { false }
    }

    @JavascriptInterface
    fun writeToTree(dirUri: String, name: String, mime: String, b64: String): Boolean {
        return try {
            val data = Base64.decode(b64, Base64.NO_WRAP)
            FileHelper.writeToTree(context, Uri.parse(dirUri), name, mime, data)
            true
        } catch (_: Exception) { false }
    }

    @JavascriptInterface
    fun listFiles(dir: String): Array<String> {
        val f = safeFile(dir) ?: return emptyArray()
        return (f.listFiles() ?: emptyArray()).map { it.name }.toTypedArray()
    }

    @JavascriptInterface
    fun getSessionMeta(): String = session.meta().toString()

    @JavascriptInterface
    fun getCookie(): String = session.cookie()

    @JavascriptInterface
    fun saveSessionCookie(cookie: String, name: String, avatar: String, userId: String) {
        session.save(cookie, name, avatar, userId)
    }

    @JavascriptInterface
    fun clearSession() = session.clear()

    @JavascriptInterface
    fun setStatusBarColor(hex: String) {
        activity.runOnUiThread {
            try { activity.setStatusBarHex(hex) } catch (_: Exception) { /* ignore */ }
        }
    }

    @JavascriptInterface
    fun postMessage(msg: String) = activity.handleBridgeMessage(msg)

    @JavascriptInterface
    fun http(
        id: Int,
        url: String,
        method: String,
        headersJson: String,
        body: String,
        timeout: Int,
        binary: Boolean
    ) {
        pool.execute {
            var status = 0
            var headers = "{}"
            var b64 = ""
            var err = ""
            try {
                val conn = URL(url).openConnection() as HttpURLConnection
                conn.connectTimeout = timeout.coerceIn(3000, 60000)
                conn.readTimeout = timeout.coerceIn(3000, 60000)
                conn.instanceFollowRedirects = true
                conn.requestMethod = if (method.equals("POST", true)) "POST" else "GET"
                conn.setRequestProperty("User-Agent", FQWebUA)
                conn.setRequestProperty("Accept", "text/html,application/json,*/*")
                conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9")
                conn.setRequestProperty("Accept-Encoding", "gzip")
                conn.setRequestProperty("Referer", "https://fanqienovel.com/")
                val h = JSONObject(headersJson)
                for (k in h.keys()) conn.setRequestProperty(k, h.getString(k))
                if (conn.requestMethod == "POST") {
                    conn.doOutput = true
                    if (!conn.requestProperties.containsKey("Content-Type")) {
                        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    }
                    val payload = body.toByteArray(Charsets.UTF_8)
                    conn.outputStream.use { it.write(payload) }
                }
                status = conn.responseCode
                val hObj = JSONObject()
                for ((k, v) in conn.headerFields) {
                    if (k != null && v.isNotEmpty()) hObj.put(k, v.joinToString(", "))
                }
                headers = hObj.toString()
                val stream = try { conn.inputStream } catch (_: Exception) { conn.errorStream }
                val raw = if (stream != null) {
                    val input = if ("gzip".equals(conn.contentEncoding, true)) GZIPInputStream(stream) else stream
                    input.use { readLimited(it, 30L * 1024 * 1024) }
                } else ByteArray(0)
                b64 = Base64.encodeToString(raw, Base64.NO_WRAP)
                conn.disconnect()
            } catch (e: Exception) {
                err = e.message ?: "网络请求失败"
            }
            val js = "window.__fqHttpCallback && window.__fqHttpCallback(" +
                "$id,$status,${JSONObject.quote(headers)},${JSONObject.quote(b64)},${JSONObject.quote(err)})"
            evalJs(js)
        }
    }

    private fun engineCallback(id: Int, result: JSONObject) {
        evalJs("window.__fqEngineCallback && window.__fqEngineCallback(" +
            "$id,${JSONObject.quote(result.toString())})")
    }

    /** App 接口正文加速（签名 + 密钥协商 + 解密），异步回调。 */
    @JavascriptInterface
    fun engineChapter(id: Int, book: String, item: String) {
        engine.chapter(book, item) { engineCallback(id, it) }
    }

    /** 通用 App 签名请求（漫画详情 / 漫画图片等），异步回调。 */
    @JavascriptInterface
    fun engineSigned(id: Int, path: String, paramsJson: String, body: String, headersJson: String) {
        engine.signed(path, paramsJson, body.ifEmpty { null }, headersJson) { engineCallback(id, it) }
    }

    @JavascriptInterface
    fun engineStatus(id: Int) {
        engine.status { engineCallback(id, it) }
    }

    @JavascriptInterface
    fun importFile(uri: String, cap: Any?): String {
        if (!verifyCap(cap, uri, "import")) return ""
        return try {
            val u = Uri.parse(uri)
            val bytes = FileHelper.readBytes(context, u)
            val name = FileHelper.displayName(context, u)
            if (name.lowercase(Locale.ROOT).endsWith(".epub")) {
                JSONObject().put("name", name)
                    .put("files", JSONObject(FileHelper.unzipToBase64Map(bytes))).toString()
            } else {
                JSONObject().put("name", name)
                    .put("b64", Base64.encodeToString(bytes, Base64.NO_WRAP)).toString()
            }
        } catch (_: Exception) { "" }
    }

    @JavascriptInterface
    fun downloadCover(url: String, uri: String, cap: Any?): Boolean {
        if (!verifyCap(cap, uri, "cover")) return false
        try {
            val u = URL(url)
            if (u.protocol != "https") return false
            val host = u.host.lowercase(Locale.ROOT)
            val allowed = host == "fqnovelpic.com" || host.endsWith(".fqnovelpic.com") ||
                host == "fanqienovel.com" || host.endsWith(".fanqienovel.com")
            if (!allowed) return false
            val conn = u.openConnection() as HttpURLConnection
            conn.connectTimeout = 15000
            conn.readTimeout = 20000
            conn.setRequestProperty("User-Agent", FQWebUA)
            conn.setRequestProperty("Referer", "https://fanqienovel.com/")
            val bytes = conn.inputStream.use { readLimited(it, 20L * 1024 * 1024) }
            conn.disconnect()
            if (!FileHelper.isImageMagic(bytes)) return false
            context.contentResolver.openOutputStream(Uri.parse(uri))?.use { it.write(bytes) }
                ?: return false
            return true
        } catch (_: Exception) { return false }
    }

    private fun readLimited(input: java.io.InputStream, limit: Long): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(32 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            if (total > limit) throw IllegalArgumentException("响应过大")
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    companion object {
        private const val FQWebUA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
}
