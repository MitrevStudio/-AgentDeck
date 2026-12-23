package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream

/*
 * The web link (src/mesh/web-link.js): over a pipe of messages a Noise XX handshake with the prologue below, the phone
 * always the initiator, and then frames. Each Noise plaintext starts with a byte that says what it is:
 *   0 text, 1 binary, 2 / 3 a piece of one that goes on in the next message, 4 ping, 5 pong, 6 close [code:2][reason].
 * Anything else, a frame too big, a message that does not decrypt: the link is closed at once.
 */

internal const val MAX_FRAME = 16 * 1024 * 1024

private val PROLOGUE = "AgentDeck web link 1".toByteArray()
private const val HANDSHAKE_TIMEOUT_MS = 10_000L
private const val PIECE = NOISE_MAX_PLAINTEXT - 1
private const val MAX_REASON = 123

private const val TEXT = 0
private const val BINARY = 1
private const val MORE = 2
private const val PING = 4
private const val PONG = 5
private const val CLOSE = 6

/** Carries whole messages of up to [NOISE_MAX_MESSAGE] bytes, in order. */
internal interface MessagePipe {
    /** Ends (closed, not failed) when the pipe does; what arrived before that is still received. */
    val incoming: ReceiveChannel<ByteArray>

    /** Queues the message; never waits. Dropped when the pipe is closed. */
    fun send(message: ByteArray)

    /** What was queued still goes out, unless [hard]. */
    fun close(hard: Boolean = false)
}

internal data class CloseReason(val code: Int, val reason: String)

internal class SecureChannel(val socket: SecureSocket, val remoteKey: String, val hash: String)

/** The initiator's handshake. The pipe is closed when it fails: with `handshake`, or `closed` when the pipe ended. */
internal suspend fun handshake(
    pipe: MessagePipe,
    static: KeyPair,
    timeoutMs: Long = HANDSHAKE_TIMEOUT_MS,
): SecureChannel {
    try {
        return withTimeoutOrNull(timeoutMs) {
            val noise = NoiseHandshake(initiator = true, static, PROLOGUE)
            pipe.send(noise.writeMessage())
            val answer = pipe.incoming.receiveCatching().getOrNull()
                ?: throw LinkException("closed", "The connection closed during the handshake.")
            noise.readMessage(answer)
            pipe.send(noise.writeMessage())
            val remoteKey = checkNotNull(noise.remoteStatic).toHex()
            val hash = checkNotNull(noise.hash).toHex()
            SecureChannel(SecureSocket(pipe, noise.split()), remoteKey, hash)
        } ?: throw LinkException("handshake", "No handshake in time.")
    } catch (e: Throwable) {
        pipe.close(hard = true)
        throw if (e is NoiseException) LinkException("handshake", e.message ?: "The handshake failed.") else e
    }
}

/** The encrypted frames of a link. Confined to one thread at a time, as its ciphers are. */
internal class SecureSocket(private val pipe: MessagePipe, ciphers: TransportCiphers) {
    private val outgoing = ciphers.send
    private val incoming = ciphers.receive

    /** Set once the socket is closed, by whoever closed it. */
    var closeReason: CloseReason? = null
        private set

    /** How many messages arrived: any one after a ping shows that the other side is there. */
    val received = MutableStateFlow(0L)

    fun send(text: String) {
        if (closeReason != null) return
        val bytes = text.toByteArray()
        if (bytes.size > MAX_FRAME) return abort(1009, "too big")
        var at = 0
        do {
            val end = minOf(at + PIECE, bytes.size)
            put(TEXT or (if (end < bytes.size) MORE else 0), bytes, at, end)
            at = end
        } while (at < bytes.size && closeReason == null)
    }

    fun ping() {
        if (closeReason == null) put(PING)
    }

    /** The next text frame, or null once the socket is closed. Pings are answered here; binary frames are not for us. */
    suspend fun receive(): String? {
        val frame = ByteArrayOutputStream(0)
        var size = 0
        var binaryFrame: Boolean? = null
        while (closeReason == null) {
            val message = pipe.incoming.receiveCatching().getOrNull()
            if (closeReason != null) break
            if (message == null) {
                finish(1006, "")
                break
            }
            val plain = try {
                incoming.decrypt(message)
            } catch (_: NoiseException) {
                abort(1002, "broken message")
                break
            }
            received.value++
            if (plain.isEmpty()) {
                abort(1002, "empty message")
                break
            }
            when (val type = plain[0].toInt()) {
                TEXT, BINARY, TEXT or MORE, BINARY or MORE -> {
                    val binary = type and BINARY != 0
                    if (binaryFrame != null && binaryFrame != binary) {
                        abort(1002, "mixed frame")
                        break
                    }
                    size += plain.size - 1
                    if (size > MAX_FRAME) {
                        abort(1009, "too big")
                        break
                    }
                    val last = type and MORE == 0
                    if (last && !binary && frame.size() == 0) return String(plain, 1, plain.size - 1, Charsets.UTF_8)
                    if (!binary) frame.write(plain, 1, plain.size - 1)
                    if (last && !binary) return frame.toByteArray().decodeToString()
                    binaryFrame = if (last) null else binary
                    if (last) size = 0
                }
                PING -> put(PONG)
                PONG -> Unit
                CLOSE -> {
                    val code = if (plain.size >= 3) (plain[1].toInt() and 255 shl 8) or (plain[2].toInt() and 255) else 1005
                    val reason = if (plain.size > 3) String(plain, 3, minOf(plain.size - 3, MAX_REASON), Charsets.UTF_8) else ""
                    finish(code, reason)
                    pipe.close()
                }
                else -> abort(1002, "unknown message")
            }
        }
        return null
    }

    fun close(code: Int, reason: String) {
        if (closeReason != null) return
        val text = reason.toByteArray()
        val data = byteArrayOf((code shr 8).toByte(), code.toByte()) + text.copyOf(minOf(text.size, MAX_REASON))
        put(CLOSE, data)
        finish(code, reason)
        pipe.close()
    }

    /** At once, without a word to the other side: it is dead, or not to be talked to. */
    fun abort(code: Int, reason: String) {
        if (closeReason != null) return // closed already, perhaps with something still on its way out
        finish(code, reason)
        pipe.close(hard = true)
    }

    private fun finish(code: Int, reason: String) {
        closeReason = CloseReason(code, reason)
    }

    private fun put(type: Int, data: ByteArray = ByteArray(0), from: Int = 0, to: Int = data.size) {
        val plain = ByteArray(1 + to - from)
        plain[0] = type.toByte()
        data.copyInto(plain, 1, from, to)
        try {
            pipe.send(outgoing.encrypt(plain))
        } catch (_: NoiseException) {
            abort(1011, "cipher")
        }
    }
}
