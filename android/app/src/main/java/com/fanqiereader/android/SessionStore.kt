package com.fanqiereader.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 登录 Cookie 使用 Android Keystore (AES-256-GCM) 加密保存，
 * 对应桌面版的 Windows DPAPI 保护；昵称/头像等非敏感信息另存 session.json。
 */
class SessionStore(private val context: Context) {
    private val alias = "fanqie_cookie_aes"
    private val metaFile get() = File(context.filesDir, "session.json")
    private val blobFile get() = File(context.filesDir, "session.bin")

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.secretKey?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        return cipher.iv + cipher.doFinal(plain)
    }

    private fun decrypt(data: ByteArray): String {
        val iv = data.copyOfRange(0, 12)
        val ct = data.copyOfRange(12, data.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ct), Charsets.UTF_8)
    }

    @Synchronized
    fun save(cookie: String, name: String, avatar: String, userId: String) {
        blobFile.writeBytes(encrypt(cookie.toByteArray(Charsets.UTF_8)))
        metaFile.writeText(
            JSONObject()
                .put("name", name)
                .put("avatar", avatar)
                .put("userId", userId)
                .put("at", System.currentTimeMillis())
                .toString(),
            Charsets.UTF_8
        )
    }

    @Synchronized
    fun clear() {
        blobFile.delete()
        metaFile.delete()
    }

    @Synchronized
    fun meta(): JSONObject {
        val obj = try {
            JSONObject(metaFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            JSONObject()
        }
        val cookie = try {
            if (blobFile.exists()) decrypt(blobFile.readBytes()) else ""
        } catch (_: Exception) {
            ""
        }
        return obj.put("cookie", cookie)
    }

    @Synchronized
    fun cookie(): String = meta().optString("cookie", "")
}
