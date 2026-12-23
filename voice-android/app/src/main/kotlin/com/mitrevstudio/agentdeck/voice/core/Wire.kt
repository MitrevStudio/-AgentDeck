package com.mitrevstudio.agentdeck.voice.core

import com.mitrevstudio.agentdeck.voice.link.LinkException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/** A session that finished, or [waiting]: that waits for the user. */
data class News(val waiting: Boolean, val title: String)

/** The `voice.*` contract, version 1 (docs/DESIGN.md 2). What comes in is read leniently: a missing field is no crash. */
object Wire {
    const val VERSION = 1

    fun start(sdp: String, muted: Boolean, locale: String, output: Output, takeover: Boolean, watchAfterS: Int? = null, brief: Boolean = false, wake: String? = null, locked: Boolean = false) = buildJsonObject {
        put("v", VERSION)
        put("sdp", sdp)
        put("muted", muted)
        put("locale", locale)
        put("output", output.wire)
        if (takeover) put("takeover", true)
        if (locked) put("locked", true)
        // A computer that knows no watch passes over these.
        if (watchAfterS != null) put("watch", buildJsonObject { put("after", watchAfterS) })
        if (wake != null) put("wake", wake) else if (brief) put("brief", true)
    }

    fun offer(conversation: String, request: JsonElement, sdp: String) = buildJsonObject {
        put("conversation", conversation)
        put("request", request)
        put("sdp", sdp)
    }

    /** [request]: which offer this connection answers to, null for the one sent with the start. [unlocked]: the phone, locked at the start, is so no more. */
    fun peer(conversation: String, request: JsonElement?, ice: String, connection: String, muted: Boolean, unlocked: Boolean = false) = buildJsonObject {
        put("conversation", conversation)
        if (request != null) put("request", request)
        put("ice", ice)
        put("connection", connection)
        put("muted", muted)
        if (unlocked) put("locked", false)
    }

    fun mute(conversation: String, on: Boolean) = buildJsonObject { put("conversation", conversation); put("on", on) }
    /** With no conversation: whatever this phone has there, a start it gave up waiting for included. */
    fun stop(conversation: String) = buildJsonObject { if (conversation.isNotEmpty()) put("conversation", conversation) }
    fun resume(conversation: String, seq: Long) = buildJsonObject { put("conversation", conversation); put("seq", seq) }

    fun watch(watch: String) = buildJsonObject { put("watch", watch) }
    fun watched(watch: String, seq: Long) = buildJsonObject { put("watch", watch); put("seq", seq) }

    /** What a watch has to tell: `{ kind, title }`. */
    fun news(items: JsonElement?): List<News> = items.array().orEmpty().mapNotNull { it.obj() }.map { News(it.text("kind") == "waiting", Notices.clean(it.text("title"))) }

    fun problemOf(error: Throwable): Problem = when ((error as? LinkException)?.code) {
        "voiceUnavailable" -> Problem.UNAVAILABLE
        "voiceNoKey" -> Problem.NO_KEY
        "voiceBusy" -> Problem.BUSY
        "voiceGone" -> Problem.ENDED_THERE
        "notAllowed" -> Problem.NOT_ALLOWED
        "appOutdated" -> Problem.APP_OUTDATED
        "wrongNode" -> Problem.WRONG_COMPUTER
        "noHub" -> Problem.NO_RELAY
        "unpaired" -> Problem.UNPAIRED
        "unknownMethod", "nodeOutdated" -> Problem.OUTDATED
        "offline", "closed", "unreachable", "timeout" -> Problem.COMPUTER_OFFLINE
        else -> Problem.FAILED
    }

    /** The `errorCode` of a `state` event: the engine's codes. */
    fun problemOfCode(code: String): Problem = when (code) {
        "noKey" -> Problem.NO_KEY
        "audio" -> Problem.AUDIO_FAILED
        else -> Problem.FAILED
    }

    /** Reasons of a `state` off that are troubles rather than ends. */
    fun problemOfReason(reason: String): Problem? = when (reason) {
        "unpaired" -> Problem.UNPAIRED
        "linkLost" -> Problem.LINK_TIMEOUT
        "unanswered" -> Problem.AUDIO_FAILED
        "error" -> Problem.FAILED
        else -> null
    }

    fun endReason(reason: String): EndReason = when (reason) {
        "idle" -> EndReason.IDLE
        "timeCap" -> EndReason.TIME_CAP
        "sleep" -> EndReason.SLEEP
        "takeover" -> EndReason.MOVED
        "window" -> EndReason.FROM_COMPUTER
        "quit" -> EndReason.QUIT
        else -> EndReason.OTHER
    }
}

fun JsonElement?.obj(): JsonObject? = this as? JsonObject
fun JsonElement?.array(): JsonArray? = this as? JsonArray
fun JsonObject.text(name: String): String = (this[name] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull.orEmpty()
fun JsonObject.flag(name: String): Boolean? = (this[name] as? JsonPrimitive)?.booleanOrNull
fun JsonObject.number(name: String): Long? = (this[name] as? JsonPrimitive)?.longOrNull
