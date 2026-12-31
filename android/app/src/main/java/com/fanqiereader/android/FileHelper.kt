package com.fanqiereader.android

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.documentfile.provider.DocumentFile
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.zip.ZipInputStream
import kotlin.math.min

object FileHelper {
    private const val MAX_IMPORT = 200L * 1024 * 1024
    private const val MAX_UNZIPPED = 100L * 1024 * 1024
    private const val MAX_ENTRIES = 3000

    fun displayName(context: Context, uri: Uri): String {
        if (uri.scheme == "file") return File(uri.path ?: "").name
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) return c.getString(idx) ?: "book"
            }
        }
        return "book"
    }

    fun readBytes(context: Context, uri: Uri): ByteArray {
        val stream = context.contentResolver.openInputStream(uri)
            ?: throw IllegalArgumentException("无法打开文件")
        return stream.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > MAX_IMPORT) throw IllegalArgumentException("文件过大（上限 200MB）")
                out.write(buf, 0, n)
            }
            out.toByteArray()
        }
    }

    fun unzipToBase64Map(bytes: ByteArray): Map<String, String> {
        val result = LinkedHashMap<String, String>()
        var total = 0L
        ZipInputStream(bytes.inputStream()).use { zip ->
            var entry = zip.nextEntry
            var count = 0
            while (entry != null) {
                if (!entry.isDirectory) {
                    if (++count > MAX_ENTRIES) throw IllegalArgumentException("EPUB 条目过多")
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(32 * 1024)
                    while (true) {
                        val n = zip.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > MAX_UNZIPPED) throw IllegalArgumentException("EPUB 解压后过大")
                        out.write(buf, 0, n)
                    }
                    result[entry.name] = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
                }
                entry = zip.nextEntry
            }
        }
        return result
    }

    fun writeToTree(context: Context, dirUri: Uri, name: String, mime: String, data: ByteArray): String {
        val dir = DocumentFile.fromTreeUri(context, dirUri)
            ?: throw IllegalArgumentException("导出目录不可用")
        val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
        val target = dir.createFile(mime, safe) ?: throw IllegalArgumentException("无法在所选目录创建文件")
        context.contentResolver.openOutputStream(target.uri)?.use { it.write(data) }
            ?: throw IllegalArgumentException("无法写入所选目录")
        return "${dirUri}/$safe"
    }

    fun isImageMagic(bytes: ByteArray): Boolean {
        if (bytes.size < 12) return false
        val ascii = String(bytes, 0, min(12, bytes.size), Charsets.ISO_8859_1)
        return (bytes[0] == 0xff.toByte() && bytes[1] == 0xd8.toByte() && bytes[2] == 0xff.toByte()) ||
            (bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() && bytes[2] == 0x4e.toByte() && bytes[3] == 0x47.toByte()) ||
            (ascii.startsWith("RIFF") && ascii.substring(8, 12) == "WEBP") ||
            ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")
    }
}
