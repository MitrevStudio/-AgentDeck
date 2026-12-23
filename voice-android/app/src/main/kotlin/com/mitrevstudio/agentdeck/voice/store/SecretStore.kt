package com.mitrevstudio.agentdeck.voice.store

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The phone's Noise key and its paired computers. An AES-256-GCM key that never leaves the Android Keystore wraps one
 * file per entry, in the folder that no backup takes. The same form as the AgentDeck Remote app's store.
 */
class SecretStore(context: Context) : Secrets {
    private val dir = File(context.noBackupFilesDir, "secrets").apply { mkdirs() }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        // A new key while something is sealed with the old one would make that unreadable for good.
        check(dir.list().isNullOrEmpty()) { "the key is not there" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
        }.generateKey()
    }

    private fun file(name: String) = AtomicFile(File(dir, "$name.bin"))

    /** Written whole or not at all: a crash leaves the old entry or the new one. */
    @Synchronized
    override fun put(name: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key()) }
        cipher.updateAAD(name.toByteArray()) // an entry renamed to another does not decrypt
        val sealed = cipher.doFinal(value.toByteArray())
        val file = file(name)
        val out = file.startWrite()
        try {
            out.write(cipher.iv)
            out.write(sealed)
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }

    @Synchronized
    override fun clear() {
        dir.listFiles()?.forEach { it.delete() }
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(ALIAS)
    }

    @Synchronized
    override fun get(name: String): String? {
        val file = file(name)
        if (!file.baseFile.exists()) return null
        val all = file.readFully()
        require(all.size > IV_BYTES + TAG_BITS / 8) { "damaged entry" }
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, all, 0, IV_BYTES)) }
        cipher.updateAAD(name.toByteArray())
        return String(cipher.doFinal(all, IV_BYTES, all.size - IV_BYTES))
    }

    private companion object {
        const val ALIAS = "agentdeck.voice.v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
    }
}
