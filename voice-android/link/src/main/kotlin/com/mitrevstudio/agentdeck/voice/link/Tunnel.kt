package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okio.Buffer
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException

/** As src/mesh/relay.js: a piece of a tunnel's bytes, its base64, and what may wait here to go out. */
private const val PIECE = 32768L
private const val MAX_DATA = 43692
private const val MAX_BACKLOG = 32 * 1024 * 1024
private const val RELAY_TIMEOUT_MS = 30_000L
private const val WAITING_MESSAGES = 64

/**
 * A stream of bytes through a relay, as a pipe of messages: each goes as [length:4][message]. The bytes travel as
 * relay.data requests over the relay's own link, at most [ahead] of them unanswered (that is the flow control), and
 * whatever gathers meanwhile goes together in the next one. Confined to the thread of [hub].
 */
internal class Tunnel(
    val id: String,
    val hub: PeerLink,
    private val scope: CoroutineScope,
    private val ahead: Int,
    private val onGone: (Tunnel) -> Unit,
) : MessagePipe {
    override val incoming = Channel<ByteArray>(WAITING_MESSAGES)

    private val outgoing = Buffer()
    private val input = Buffer()
    private var unanswered = 0
    private var gone = false
    private var saidGoodbye = false

    override fun send(message: ByteArray) {
        if (gone) return
        outgoing.writeInt(message.size).write(message)
        if (outgoing.size > MAX_BACKLOG) return close(hard = true)
        flush()
    }

    override fun close(hard: Boolean) {
        if (hard) outgoing.clear()
        incoming.cancel()
        leave()
        flush() // says goodbye once nothing waits
    }

    /** The other side or the relay's link ended it. */
    fun end() {
        saidGoodbye = true
        outgoing.clear()
        incoming.close()
        leave()
    }

    /** Bytes from the other end, as base64. Waits while messages are not taken; throws when they are not ours. */
    suspend fun receive(data: String?) {
        if (data == null || data.length > MAX_DATA) throw invalidData()
        val bytes = try {
            Base64.getDecoder().decode(data)
        } catch (_: IllegalArgumentException) {
            throw invalidData()
        }
        input.write(bytes)
        while (!gone && input.size >= 4) {
            val length = input.peek().readInt()
            if (length !in 1..NOISE_MAX_MESSAGE) return close(hard = true)
            if (input.size < 4 + length) return // less than one message stays between calls
            input.skip(4)
            try {
                incoming.send(input.readByteArray(length.toLong()))
            } catch (_: ClosedSendChannelException) {
                return
            } catch (e: CancellationException) {
                if (gone) return else throw e // the pipe was closed while this waited
            }
        }
    }

    private fun leave() {
        if (gone) return
        gone = true
        onGone(this)
    }

    private fun flush() {
        while (unanswered < ahead && !outgoing.exhausted()) {
            val piece = outgoing.readByteArray(minOf(outgoing.size, PIECE))
            unanswered++
            relay("relay.data", { put("data", Base64.getEncoder().encodeToString(piece)) }) { delivered ->
                unanswered--
                if (!delivered) {
                    outgoing.clear()
                    if (!gone) close(hard = true)
                }
                flush()
            }
        }
        // What was sent has to be through first: closing drops what a relay still holds.
        if (gone && !saidGoodbye && outgoing.exhausted() && unanswered == 0) {
            saidGoodbye = true
            relay("relay.close", {}) {}
        }
    }

    /** Sent before this returns, so pieces keep their order. */
    private fun relay(method: String, params: JsonObjectBuilder.() -> Unit, then: (Boolean) -> Unit) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val delivered = try {
                hub.call(method, buildJsonObject { put("id", id); params() }, RELAY_TIMEOUT_MS)
                true
            } catch (_: LinkException) {
                false
            }
            then(delivered)
        }
    }

    suspend fun open(path: List<String>, timeoutMs: Long) {
        try {
            hub.call("relay.open", buildJsonObject { put("id", id); put("path", JsonArray(path.map(::JsonPrimitive))); put("web", true) }, timeoutMs)
        } catch (e: Throwable) {
            close(hard = true)
            throw if (e is LinkException) LinkException("unreachable", e.message ?: "The relay refused.") else e
        }
    }
}

private fun invalidData() = LinkException("invalidData", "Invalid tunnel data")
