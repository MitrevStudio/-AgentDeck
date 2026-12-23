package com.mitrevstudio.agentdeck.voice.link

import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private const val HEX_DIGITS = "0123456789abcdef"
private val HEX_32 = Regex("[0-9a-f]{64}")

internal val secureRandom = SecureRandom()

internal fun randomBytes(size: Int) = ByteArray(size).also(secureRandom::nextBytes)

internal fun ByteArray.toHex(): String = buildString(size * 2) {
    for (b in this@toHex) {
        append(HEX_DIGITS[(b.toInt() shr 4) and 15])
        append(HEX_DIGITS[b.toInt() and 15])
    }
}

/** The bytes of an even number of hex digits; throws IllegalArgumentException on anything else. */
internal fun String.hexToBytes(): ByteArray {
    require(length % 2 == 0) { "not hex" }
    return ByteArray(length / 2) { i ->
        val high = Character.digit(this[2 * i], 16)
        val low = Character.digit(this[2 * i + 1], 16)
        require(high >= 0 && low >= 0) { "not hex" }
        ((high shl 4) or low).toByte()
    }
}

/** 32 bytes as 64 lowercase hex digits: a node id, a key, a point, a hash. */
internal fun String.isHex32(): Boolean = HEX_32.matches(this)

internal fun digest(algorithm: String, vararg parts: ByteArray): ByteArray =
    MessageDigest.getInstance(algorithm).run {
        parts.forEach(::update)
        digest()
    }

internal fun sha256(vararg parts: ByteArray) = digest("SHA-256", *parts)

internal fun hmacSha256(key: ByteArray, vararg parts: ByteArray): ByteArray =
    Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        parts.forEach(::update)
        doFinal()
    }
