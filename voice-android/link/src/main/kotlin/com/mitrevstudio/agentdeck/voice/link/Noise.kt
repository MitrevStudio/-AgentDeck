package com.mitrevstudio.agentdeck.voice.link

import org.bouncycastle.crypto.InvalidCipherTextException
import org.bouncycastle.crypto.modes.ChaCha20Poly1305
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.KeyParameter
import org.bouncycastle.math.ec.rfc7748.X25519
import java.nio.ByteBuffer
import java.nio.ByteOrder

/*
 * Noise_XX_25519_ChaChaPoly_SHA256 (Noise Protocol Framework, revision 34), the one handshake of the web link:
 *   -> e        <- e, ee, s, es        -> s, se
 * No PSK, no rekey, no other pattern. The counterpart is src/mesh/noise.js of AgentDeck.
 *
 * Every failure is a NoiseException and leaves the handshake or cipher unusable: a broken link is closed, never
 * carried on. Not thread safe; one owner at a time.
 */

internal const val NOISE_MAX_MESSAGE = 65535
internal const val NOISE_MAX_PLAINTEXT = NOISE_MAX_MESSAGE - 16

private const val KEY_LEN = 32
private const val TAG_LEN = 16
private const val PROTOCOL_NAME = "Noise_XX_25519_ChaChaPoly_SHA256"
private val EMPTY = ByteArray(0)

internal class NoiseException(message: String) : Exception(message)

/** An X25519 keypair. Its public half is always derived, so the two cannot disagree. */
internal class KeyPair(privateKey: ByteArray) {
    val privateKey: ByteArray = privateKey.copyOf()
    val publicKey = ByteArray(KEY_LEN)

    init {
        require(privateKey.size == KEY_LEN) { "a private key is 32 bytes" }
        X25519.generatePublicKey(this.privateKey, 0, publicKey, 0)
    }

    /** Fails on a low-order point: its shared secret, all zeros, would be known to anyone. */
    fun agree(theirs: ByteArray): ByteArray {
        val shared = ByteArray(KEY_LEN)
        if (!X25519.calculateAgreement(privateKey, 0, theirs, 0, shared, 0)) throw NoiseException("low-order key")
        return shared
    }

    fun destroy() = privateKey.fill(0)

    companion object {
        fun generate() = KeyPair(randomBytes(KEY_LEN))
    }
}

/** A phone's node id: the SHA-256 of its public key, as hex. */
internal fun nodeIdOf(publicKey: ByteArray): String {
    require(publicKey.size == KEY_LEN) { "a public key is 32 bytes" }
    return sha256(publicKey).toHex()
}

/** The specification's CipherState: a key and its message counter. [nonce] is settable for tests only. */
private class CipherState(private val key: ByteArray, var nonce: Long = 0) {
    private val cipher = ChaCha20Poly1305()

    fun encrypt(ad: ByteArray, plaintext: ByteArray) = run(true, ad, plaintext)

    fun decrypt(ad: ByteArray, ciphertext: ByteArray): ByteArray {
        if (ciphertext.size < TAG_LEN) throw NoiseException("message too short")
        return try {
            run(false, ad, ciphertext)
        } catch (_: InvalidCipherTextException) {
            throw NoiseException("decryption failed")
        }
    }

    private fun run(encrypt: Boolean, ad: ByteArray, input: ByteArray): ByteArray {
        // The counter is unsigned; 2^64-1 is reserved by the specification, so it is never used and never wraps.
        if (nonce == -1L) throw NoiseException("nonce exhausted")
        val iv = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN).putInt(0).putLong(nonce).array()
        cipher.init(encrypt, AEADParameters(KeyParameter(key), 8 * TAG_LEN, iv, ad))
        val out = ByteArray(cipher.getOutputSize(input.size))
        val written = cipher.processBytes(input, 0, input.size, out, 0)
        cipher.doFinal(out, written)
        nonce++
        return out
    }

    fun destroy() = key.fill(0)
}

/** One direction of a finished link. Messages decrypt only in the order they were encrypted, each once. */
internal class TransportCipher internal constructor(key: ByteArray, firstNonce: Long = 0) {
    private val state = CipherState(key, firstNonce)
    private var broken = false

    fun encrypt(plaintext: ByteArray): ByteArray = guarded {
        if (plaintext.size > NOISE_MAX_PLAINTEXT) throw NoiseException("plaintext too long")
        state.encrypt(EMPTY, plaintext)
    }

    fun decrypt(message: ByteArray): ByteArray = guarded {
        if (message.size > NOISE_MAX_MESSAGE) throw NoiseException("message too long")
        state.decrypt(EMPTY, message)
    }

    private inline fun guarded(block: () -> ByteArray): ByteArray {
        if (broken) throw NoiseException("cipher unusable after an error")
        try {
            return block()
        } catch (e: Exception) {
            broken = true
            state.destroy()
            throw e
        }
    }
}

internal class TransportCiphers(val send: TransportCipher, val receive: TransportCipher)

/**
 * One XX handshake. The turns are fixed: initiator writes, responder writes, initiator writes. Payloads are not bound
 * to an authenticated peer until it is [done]: nothing secret goes in them.
 *
 * [fixedEphemeral] is for test vectors ONLY; a real handshake takes a fresh key.
 */
internal class NoiseHandshake(
    private val initiator: Boolean,
    private val static: KeyPair,
    prologue: ByteArray = EMPTY,
    private val fixedEphemeral: KeyPair? = null,
) {
    private enum class Token { E, S, EE, ES, SE }

    /** The tokens of a message and its size without the payload. */
    private enum class Step(val overhead: Int, vararg val tokens: Token) {
        FIRST(KEY_LEN, Token.E),
        SECOND(2 * KEY_LEN + 2 * TAG_LEN, Token.E, Token.EE, Token.S, Token.ES),
        THIRD(KEY_LEN + 2 * TAG_LEN, Token.S, Token.SE),
    }

    private var transcript = PROTOCOL_NAME.toByteArray() // exactly 32 bytes, so it is the first hash as it is
    private var chainingKey = transcript.copyOf()
    private var cipher: CipherState? = null
    private var ephemeral: KeyPair? = null
    private var theirEphemeral: ByteArray? = null
    private var theirStatic: ByteArray? = null
    private var step = 0
    private var failed = false
    private var split = false

    init {
        mixHash(prologue)
    }

    val done: Boolean get() = !failed && step == Step.entries.size

    /** The other side's static key once it arrived; to be trusted only once [done]. */
    val remoteStatic: ByteArray? get() = if (failed) null else theirStatic?.copyOf()

    /** The handshake hash once done: the same on both sides only for the same handshake (channel binding). */
    val hash: ByteArray? get() = if (done) transcript.copyOf() else null

    fun writeMessage(payload: ByteArray = EMPTY): ByteArray = turn(writing = true) { step ->
        if (payload.size + step.overhead > NOISE_MAX_MESSAGE) throw NoiseException("payload too long")
        var message = EMPTY
        for (token in step.tokens) when (token) {
            Token.E -> {
                val own = (fixedEphemeral ?: KeyPair.generate()).also { ephemeral = it }
                mixHash(own.publicKey)
                message += own.publicKey
            }
            Token.S -> message += encryptAndHash(static.publicKey)
            else -> mixKey(agree(token))
        }
        message + encryptAndHash(payload)
    }

    fun readMessage(message: ByteArray): ByteArray = turn(writing = false) { step ->
        if (message.size > NOISE_MAX_MESSAGE) throw NoiseException("message too long")
        if (message.size < step.overhead) throw NoiseException("message too short")
        var at = 0
        fun take(size: Int) = message.copyOfRange(at, at + size).also { at += size }
        for (token in step.tokens) when (token) {
            Token.E -> theirEphemeral = take(KEY_LEN).also(::mixHash)
            Token.S -> theirStatic = decryptAndHash(take(KEY_LEN + TAG_LEN))
            else -> mixKey(agree(token))
        }
        decryptAndHash(take(message.size - at))
    }

    /** The two transport ciphers, once. The handshake's secrets are wiped; [hash] stays. */
    fun split(): TransportCiphers {
        if (failed) throw NoiseException("handshake unusable after an error")
        if (!done) throw NoiseException("handshake not done")
        if (split) throw NoiseException("already split")
        split = true
        val (first, second) = hkdf(EMPTY)
        chainingKey.fill(0)
        cipher?.destroy()
        if (fixedEphemeral == null) ephemeral?.destroy()
        val fromInitiator = TransportCipher(first)
        val fromResponder = TransportCipher(second)
        return if (initiator) TransportCiphers(fromInitiator, fromResponder) else TransportCiphers(fromResponder, fromInitiator)
    }

    private inline fun turn(writing: Boolean, block: (Step) -> ByteArray): ByteArray {
        if (failed) throw NoiseException("handshake unusable after an error")
        val current = Step.entries.getOrNull(step) ?: throw NoiseException("handshake already done")
        try {
            val initiatorWrites = step % 2 == 0
            if (writing != (initiatorWrites == initiator)) throw NoiseException("out of turn")
            return block(current).also { step++ }
        } catch (e: Exception) {
            failed = true
            cipher?.destroy()
            throw e
        }
    }

    /** A DH token names the initiator's key first: ES is the initiator's ephemeral with the responder's static. */
    private fun agree(token: Token): ByteArray {
        val ownEphemeral = when (token) {
            Token.EE -> true
            Token.ES -> initiator
            else -> !initiator
        }
        val theirEphemeralUsed = when (token) {
            Token.EE -> true
            Token.ES -> !initiator
            else -> initiator
        }
        return checkNotNull(if (ownEphemeral) ephemeral else static)
            .agree(checkNotNull(if (theirEphemeralUsed) theirEphemeral else theirStatic))
    }

    private fun mixHash(data: ByteArray) {
        transcript = sha256(transcript, data)
    }

    private fun mixKey(material: ByteArray) {
        val (nextChainingKey, key) = hkdf(material)
        chainingKey = nextChainingKey
        cipher?.destroy()
        cipher = CipherState(key)
    }

    private fun hkdf(material: ByteArray): Pair<ByteArray, ByteArray> {
        val secret = hmacSha256(chainingKey, material)
        val first = hmacSha256(secret, byteArrayOf(1))
        return first to hmacSha256(secret, first, byteArrayOf(2))
    }

    private fun encryptAndHash(plaintext: ByteArray): ByteArray =
        (cipher?.encrypt(transcript, plaintext) ?: plaintext).also(::mixHash)

    private fun decryptAndHash(ciphertext: ByteArray): ByteArray =
        (cipher?.decrypt(transcript, ciphertext) ?: ciphertext).also { mixHash(ciphertext) }
}
