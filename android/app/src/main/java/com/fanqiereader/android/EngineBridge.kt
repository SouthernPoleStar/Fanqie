package com.fanqiereader.android

import android.content.Context
import android.util.Log
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * App 签名引擎桥（Chaquopy / Python 3.11）。
 *
 * 直接运行上游 engine/fanqie_all.py，完整支持设备注册、密钥协商、
 * x-gorgon/x-helios/x-medusa 签名与正文 AES 解密。
 * 所有 Python 调用都序列化到单线程，避免并发改写设备池文件。
 */
class EngineBridge(private val context: Context) {
    private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "fq-python-engine") }
    private var module: com.chaquo.python.PyObject? = null
    private var initError = ""
    private var ready = false

    init {
        executor.execute { startPython() }
    }

    private fun ensureCaBundle(): String {
        val dir = File("/system/etc/security/cacerts")
        if (!dir.isDirectory) return ""
        val out = File(context.filesDir, "engine/cacert.pem")
        if (out.isFile && out.length() > 0) return out.absolutePath
        return try {
            val sb = StringBuilder()
            dir.listFiles()?.forEach { f ->
                if (f.isFile && f.length() < 100_000) {
                    sb.append(f.readText(Charsets.US_ASCII)).append('\n')
                }
            }
            out.parentFile?.mkdirs()
            out.writeText(sb.toString(), Charsets.US_ASCII)
            out.absolutePath
        } catch (e: Exception) {
            Log.w(TAG, "CA bundle: ${e.message}")
            ""
        }
    }

    private fun startPython() {
        try {
            if (!Python.isStarted()) {
                Python.start(AndroidPlatform(context.applicationContext))
            }
            val py = Python.getInstance()
            module = py.getModule("android_engine")
            val ca = ensureCaBundle()
            val result = module!!.callAttr("init", context.filesDir.absolutePath, ca)
                .toJava(String::class.java)
            val obj = JSONObject(result)
            ready = obj.optBoolean("ready", false)
            initError = obj.optString("error", "")
            Log.i(TAG, "engine ready=$ready devices=${obj.optInt("devices")} ca=${obj.optString("ca")} $initError")
        } catch (e: Exception) {
            initError = "${e.javaClass.simpleName}: ${e.message}"
            Log.e(TAG, "engine init failed: $initError")
        }
    }

    private fun call(func: String, vararg args: Any?): String {
        val m = module
        if (m == null || !ready) {
            // 首次启动需解压 Python 标准库，最多等待 30 秒再判定失败
            for (i in 0..59) {
                Thread.sleep(500)
                if (ready && module != null) break
                if (initError.isNotEmpty() && i > 4) break
            }
        }
        val target = module
            ?: return JSONObject().put("ok", false).put("error", initError.ifEmpty { "引擎未就绪" }).toString()
        return try {
            target.callAttr(func, *args).toJava(String::class.java)
        } catch (e: Exception) {
            JSONObject().put("ok", false)
                .put("error", "${e.javaClass.simpleName}: ${e.message}")
                .toString()
        }
    }

    fun status(cb: (JSONObject) -> Unit) {
        executor.execute {
            val raw = call("status")
            cb(parse(raw))
        }
    }

    fun chapter(bookId: String, itemId: String, cb: (JSONObject) -> Unit) {
        executor.execute {
            val raw = call("chapter", bookId, itemId)
            cb(parse(raw))
        }
    }

    fun signed(path: String, paramsJson: String, body: String?, headersJson: String, cb: (JSONObject) -> Unit) {
        executor.execute {
            val raw = call("signed", path, paramsJson, body ?: "", headersJson)
            cb(parse(raw))
        }
    }

    private fun parse(raw: String): JSONObject =
        try { JSONObject(raw) } catch (_: Exception) {
            JSONObject().put("ok", false).put("error", "引擎返回格式异常")
        }

    companion object {
        private const val TAG = "FanqieEngine"
    }
}
