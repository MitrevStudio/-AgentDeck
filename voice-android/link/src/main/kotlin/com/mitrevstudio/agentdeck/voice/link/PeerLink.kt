package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

private const val HEARTBEAT_MS = 15_000L

/** The string at [key], or null when there is none (a number or a boolean is none). */
internal fun JsonElement?.string(key: String): String? =
    ((this as? JsonObject)?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

/**
 * What two nodes say over a link (src/mesh/protocol.js), the same both ways: requests {id, method, params}, answers
 * {id, result} or {id, error: {code, message}} and events {event, data}. Confined to one thread at a time.
 */
internal class PeerLink(private val socket: SecureSocket, private val handler: Handler) {
    /** Both are called one at a time, in the order things arrived; the next one waits. */
    interface Handler {
        /** [size]: how long the message was. */
        fun onEvent(name: String, data: JsonElement, size: Int)

        /** The answer, or a LinkException. */
        suspend fun onRequest(method: String, params: JsonElement): JsonElement
    }

    /** Completed once, when the link is over, whoever ended it. */
    val closed = CompletableDeferred<CloseReason>()

    private val pending = HashMap<Long, CompletableDeferred<JsonElement>>()
    private var nextId = 1L

    /** Reads the link until it is over. */
    suspend fun run() {
        try {
            coroutineScope {
                val heartbeat = launch { heartbeat() }
                while (true) dispatch(socket.receive() ?: break)
                heartbeat.cancel()
            }
        } finally {
            socket.abort(1006, "") // nothing when it is closed already
            finish(socket.closeReason ?: CloseReason(1006, ""))
        }
    }

    suspend fun call(method: String, params: JsonObject, timeoutMs: Long): JsonElement {
        if (closed.isCompleted) throw linkClosed()
        val id = nextId++
        val answer = CompletableDeferred<JsonElement>()
        pending[id] = answer
        try {
            socket.send(buildJsonObject { put("id", id); put("method", method); put("params", params) }.toString())
            return withTimeoutOrNull(timeoutMs) { answer.await() }
                ?: throw LinkException("timeout", "$method did not answer in time.")
        } finally {
            pending.remove(id)
        }
    }

    fun notify(event: String, data: JsonElement) {
        socket.send(buildJsonObject { put("event", event); put("data", data) }.toString())
    }

    /** Whether the other side shows any sign of life within [timeoutMs]. */
    suspend fun probe(timeoutMs: Long): Boolean {
        val before = socket.received.value
        socket.ping()
        return withTimeoutOrNull(timeoutMs) { socket.received.first { it != before } } != null
    }

    fun close(code: Int, reason: String) {
        socket.close(code, reason)
        finish(CloseReason(code, reason))
    }

    /** At once, for a link that is dead: nothing is said to the other side. */
    fun abort(reason: String) {
        socket.abort(1006, reason)
        finish(CloseReason(1006, reason))
    }

    private fun finish(reason: CloseReason) {
        if (!closed.complete(reason)) return
        pending.values.toList().forEach { it.completeExceptionally(linkClosed()) }
        pending.clear()
    }

    private suspend fun heartbeat() {
        while (true) {
            delay(HEARTBEAT_MS)
            if (!probe(HEARTBEAT_MS)) return abort("heartbeat timeout")
        }
    }

    private suspend fun dispatch(text: String) {
        val message = try {
            Json.parseToJsonElement(text) as? JsonObject ?: return
        } catch (_: SerializationException) {
            return
        }
        val event = message["event"]
        val method = message["method"]
        when {
            event != null -> handler.onEvent(event.text(), message["data"] ?: JsonNull, text.length)
            method != null -> answer(message["id"], method.text(), message["params"] ?: JsonObject(emptyMap()))
            else -> {
                val id = (message["id"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull ?: return
                val waiting = pending.remove(id) ?: return
                val error = message["error"]
                if (error == null || error is JsonNull) {
                    waiting.complete(message["result"] ?: JsonNull)
                } else {
                    val code = error.string("code") ?: "error"
                    waiting.completeExceptionally(LinkException(code, error.string("message") ?: code))
                }
            }
        }
    }

    private suspend fun answer(id: JsonElement?, method: String, params: JsonElement) {
        val answer = try {
            val result = handler.onRequest(method, params)
            buildJsonObject {
                id?.let { put("id", it) }
                put("result", result)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            buildJsonObject {
                id?.let { put("id", it) }
                putJsonObject("error") {
                    put("code", (e as? LinkException)?.code ?: "error")
                    put("message", e.message ?: "error")
                }
            }
        }
        socket.send(answer.toString())
    }

    private fun JsonElement.text() = (this as? JsonPrimitive)?.content ?: toString()

    private fun linkClosed() = LinkException("closed", "The link closed.")
}
