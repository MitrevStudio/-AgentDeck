package com.mitrevstudio.agentdeck.voice.link

import java.security.MessageDigest

private const val DOMAIN = "AgentDeck web pairing 1"

/** A pairing code as it is compared: no spaces or dashes, upper case, and I, L, O read as the digits they look like. */
internal fun normalizeCode(code: String): String = code
    .filterNot { it.isWhitespace() || it == '-' || it == '\uFEFF' }
    .uppercase()
    .map { if (it == 'I' || it == 'L') '1' else if (it == 'O') '0' else it }
    .joinToString("")

/** The tag a pairing names a one-time invite by; the invite (128 random bits) itself is never sent. */
internal fun inviteTag(code: String): String =
    sha256("AgentDeck invite 1\n${normalizeCode(code)}".toByteArray()).toHex()

/** Whether a proof received is the one expected, in constant time. */
internal fun sameProof(given: String?, expected: String): Boolean =
    given != null && MessageDigest.isEqual(given.toByteArray(), expected.toByteArray())

/**
 * Both sides of a pairing prove they know the code without sending it: CPace over ristretto255, over a web link
 * (src/mesh/pair-proof.js with a `binding`). [initiator] and [responder] are the two Noise static public keys as this
 * side saw them, [binding] the Noise handshake hash (all hex): someone in the middle has a handshake of their own with
 * each side, so the proofs do not match. A wrong code costs a try and what was seen of it says nothing about the code.
 */
internal class PairProof(
    code: String,
    private val initiator: String,
    private val responder: String,
    private val binding: String,
    private val isInitiator: Boolean = true,
    private val scalar: ByteArray = RistrettoPoint.randomScalar(),
) {
    class Proofs(val own: String, val expected: String)

    /** What goes to the other side: a point, as hex. */
    val share: String

    init {
        require(initiator.isHex32() && responder.isHex32() && initiator != responder) { "not two keys" }
        require(binding.isHex32()) { "not a handshake hash" }
        val c = normalizeCode(code).toByteArray()
        // The code's length first: the fields cannot run into each other.
        val length = byteArrayOf(0, c.size.toByte(), (c.size shr 8).toByte())
        val seed = digest("SHA-512", DOMAIN.toByteArray(), length, c, *texts(initiator, responder, binding))
        share = (RistrettoPoint.fromUniformBytes(seed) * scalar).toBytes().toHex()
    }

    /** The two proofs, from the other side's share; null when that is not a usable point. */
    fun finish(theirShare: String?): Proofs? {
        if (theirShare == null || !theirShare.isHex32()) return null
        val bytes = theirShare.hexToBytes()
        // The neutral element (all zeros is its only encoding) would give the same key whatever the code.
        if (bytes.all { it == 0.toByte() }) return null
        val theirs = RistrettoPoint.fromBytes(bytes) ?: return null
        val (first, second) = if (isInitiator) share to theirShare else theirShare to share
        val key = sha256(
            DOMAIN.toByteArray(), " key".toByteArray(), (theirs * scalar).toBytes(),
            *texts(first, second, initiator, responder, binding),
        )
        val ofInitiator = hmacSha256(key, "initiator".toByteArray()).toHex()
        val ofResponder = hmacSha256(key, "responder".toByteArray()).toHex()
        return if (isInitiator) Proofs(ofInitiator, ofResponder) else Proofs(ofResponder, ofInitiator)
    }

    private fun texts(vararg parts: String) = parts.map(String::toByteArray).toTypedArray()
}
