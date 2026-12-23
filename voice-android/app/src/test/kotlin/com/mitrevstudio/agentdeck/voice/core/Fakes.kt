package com.mitrevstudio.agentdeck.voice.core

import com.mitrevstudio.agentdeck.voice.link.LinkEvent
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Node
import com.mitrevstudio.agentdeck.voice.link.Peer
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

const val PC = "pc"

fun json(text: String): JsonElement = Json.parseToJsonElement(text)

class FakeMesh : MeshClient {
    override val nodes = MutableStateFlow(listOf(node(true)))
    override val events = MutableSharedFlow<LinkEvent>(extraBufferCapacity = 100)
    val calls = ArrayList<Pair<String, JsonObject>>()
    var rtt = 20L
    /** What a method answers; may delay, or throw a LinkException. */
    val answers = HashMap<String, suspend (JsonObject) -> JsonElement>()
    private var started = 0

    init {
        answers["voice.start"] = { json("""{"conversation":"c${++started}","sdp":"answer"}""") }
        answers["voice.offer"] = { json("""{"sdp":"answer again"}""") }
    }

    fun node(online: Boolean, error: String = "") = Node(PC, "PC", "desktop", online, error, "", direct = true, relayOnly = false, outdated = false)
    fun online(on: Boolean) { nodes.value = listOf(node(on)) }
    fun methods() = calls.map { it.first }
    fun count(method: String) = calls.count { it.first == method }
    fun last(method: String) = calls.last { it.first == method }.second
    fun event(text: String) { check(events.tryEmit(LinkEvent(PC, "voice", json(text)))) }
    fun watchEvent(text: String) { check(events.tryEmit(LinkEvent(PC, "voice-watch", json(text)))) }

    override suspend fun call(node: String, method: String, params: JsonObject, timeoutMs: Long): JsonElement {
        if (nodes.value.none { it.id == node && it.online }) throw LinkException("offline", "offline")
        calls += method to params
        delay(rtt)
        if (nodes.value.none { it.id == node && it.online }) throw LinkException("closed", "closed")
        return answers[method]?.invoke(params) ?: if (method.startsWith("voice.")) JsonPrimitive(true) else JsonNull
    }

    override fun start() = Unit
    override fun stop() = Unit
    override fun pause() = Unit
    override fun resume() = Unit
    var retries = 0
    override fun retryNow(drop: List<String>) { retries++ }
    override suspend fun pairAll(payload: String) = emptyList<Peer>()
    override suspend fun pairDirect(address: String, port: Int, code: String) = throw LinkException("unreachable", "")
    override suspend fun forget(node: String) = Unit
}

/** Everything of the phone at once, so that a test can ask who has the microphone at any moment. */
class FakePhone : Conditions, AudioCallFactory, AudioSession, Feedback, Awake, WatchStore {
    override var home: String? = PC
    override var microphoneAllowed = true
    override var networkUp = true
    override var lockedOut = false
    override var locked = false
    override var keysUnreadable = false
    override var locale = "bg"
    override var output = Output.SPEAKER
    var free = true
    override var mayListen = true
    override var watchAfterS: Int? = 30
    override var brief = true
    override var watch: SavedWatch? = null
    /** When the processor may sleep again, by [clock]. */
    var awakeUntil = 0L
    var clock: () -> Long = { 0 }
    override fun stay(ms: Long) { awakeUntil = maxOf(awakeUntil, clock() + ms) }
    override var bluetooth = false
    var settleMs = 0L
    override suspend fun settled() { delay(settleMs) }
    override var busy = false
    override suspend fun untilFree() { while (busy) delay(500) }
    var speaks = true
    var speakMs = 0L
    var canRegain = true

    val opened = ArrayList<Call>()
    val cues = ArrayList<Cue>()
    val said = ArrayList<Phrase>()
    var acquired = 0
    var hushed = 0
    /** What a sound was played into: an open microphone sends it to the assistant. */
    val cuesIntoOpenMic = ArrayList<Cue>()
    var released = 0
    var offerMs = 50L
    var offerFails = false
    var closeMs = 100L
    val trouble = ArrayList<String>()

    val open get() = opened.filter { !it.closed }
    val last get() = opened.last()

    inner class Call(val listener: AudioCallListener) : AudioCall {
        var closed = false
        var micOn = false
        /** The microphone was opened, silent or not. */
        var recording = false
        var playing = true
        var remote: String? = null
        var level = 0f

        override suspend fun offer(micOn: Boolean, free: suspend () -> Unit): String {
            free()
            recording = true
            if (open.size > 1) trouble += "two connections at once"
            this.micOn = micOn
            delay(offerMs)
            if (offerFails) error("no offer")
            return "offer ${opened.size}"
        }
        var answeredAt = 0L
        override suspend fun answer(sdp: String) { answeredAt = clock(); remote = sdp }
        override fun setMic(on: Boolean) { micOn = on }
        override fun setPlayback(on: Boolean) { playing = on }
        override fun outputLevel() = level
        var user = 0f
        override fun inputLevel() = if (micOn) user else 0f
        override suspend fun close() { delay(closeMs); closed = true }
        fun deaf(on: Boolean) = listener.onDeaf(on)
        fun silent(on: Boolean) = listener.onSilence(on)
        fun connected() = listener.onState("connected", "connected")
        fun failed() = listener.onState("failed", "failed")
        fun disconnected() = listener.onState("disconnected", "disconnected")
    }

    override fun create(listener: AudioCallListener) = Call(listener).also { opened += it }
    var acquiredAt = 0L
    override suspend fun acquire(): Boolean { acquiredAt = clock(); if (free) acquired++; return free }
    override suspend fun release() { released++ }
    override fun regain() = canRegain
    override fun cue(cue: Cue, ducked: Boolean) { cues += cue; if (opened.lastOrNull()?.let { !it.closed && it.micOn } == true) cuesIntoOpenMic += cue }
    override suspend fun say(phrase: Phrase): Boolean { delay(speakMs); if (speaks && !busy) said += phrase; return speaks && !busy }
    override fun hush() { hushed++ }
}
