package com.mitrevstudio.agentdeck.voice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.edit
import com.mitrevstudio.agentdeck.voice.audio.WebRtc
import com.mitrevstudio.agentdeck.voice.link.LinkEvent
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Node
import com.mitrevstudio.agentdeck.voice.link.Peer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import kotlin.coroutines.resume
import kotlin.system.exitProcess

/**
 * A stand-in for the computer and for OpenAI, inside the debug app: it answers `voice.start` with a second peer
 * connection of this phone, so everything from the tap to the audio is real except what is said. For the emulator:
 *
 *   adb shell am broadcast -n com.mitrevstudio.agentdeck.voice/.DebugReceiver --es do on      (then off)
 *   ... --es do state:standby | cue:working | event:'{"type":"mute","on":true}' | offer | close | linkdown | linkup
 *   ... --es do watch | news:Title | over (the conversation becomes a watch; its news; its end)
 *   ... --es do fail:voiceBusy (the next start) | live:busy | live:idle | live:waiting
 */
internal object Debug {
    var loopback: LoopbackMesh? = null

    fun mesh(context: Context, rtc: () -> WebRtc): MeshClient? {
        if (!prefs(context).getBoolean("loopback", false)) return null
        return LoopbackMesh(rtc).also { loopback = it }
    }

    fun peers(mesh: MeshClient): List<Peer> = if (mesh is LoopbackMesh) listOf(LoopbackMesh.peer) else emptyList()
    fun prefs(context: Context) = context.getSharedPreferences("debug", Context.MODE_PRIVATE)
}

class DebugReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val what = intent.getStringExtra("do") ?: return
        if (what == "on" || what == "off") {
            Debug.prefs(context).edit(commit = true) { putBoolean("loopback", what == "on") }
            exitProcess(0)
        }
        Debug.loopback?.command(what)
    }
}

internal class LoopbackMesh(private val rtc: () -> WebRtc) : MeshClient {
    private val scope = CoroutineScope(Dispatchers.Default)
    private fun node(online: Boolean) = listOf(Node(peer.id, peer.name, peer.kind, online, "", "", direct = true, relayOnly = false, outdated = false))
    override val nodes = MutableStateFlow(node(false))
    override val events = MutableSharedFlow<LinkEvent>(extraBufferCapacity = 256, onBufferOverflow = BufferOverflow.SUSPEND)

    private var seq = 0L
    private var conversation = ""
    private val sent = ArrayList<JsonObject>()
    private var far: PeerConnection? = null
    private var fail: String? = null
    private var watch: String? = null
    private var watchSeq = 0L
    private val news = ArrayList<JsonObject>()

    override fun start() { scope.launch { delay(300); nodes.value = node(true) } }
    override fun stop() = Unit
    override fun pause() = Unit
    override fun resume() = Unit
    override fun retryNow(drop: List<String>) = Unit
    override suspend fun pairAll(payload: String) = listOf(peer)
    override suspend fun pairDirect(address: String, port: Int, code: String) = peer
    override suspend fun forget(node: String) = Unit

    override suspend fun call(node: String, method: String, params: JsonObject, timeoutMs: Long): JsonElement {
        if (!nodes.value.single().online) throw LinkException("offline", "offline")
        Log.i(TAG, "$method${if (method == "voice.mute" || method == "voice.peer") " " + params.filterKeys { it != "conversation" } else ""}")
        delay(40)
        return when (method) {
            "voice.start" -> {
                fail?.let { fail = null; throw LinkException(it, "failed as asked") }
                watch = null
                news.clear()
                conversation = "talk-${System.nanoTime()}"
                seq = 0
                sent.clear()
                val sdp = answer(params.getValue("sdp").jsonPrimitive.content)
                scope.launch { delay(200); say { put("type", "state"); put("state", "standby"); put("muted", false) } }
                buildJsonObject { put("conversation", conversation); put("sdp", sdp) }
            }
            "voice.offer" -> buildJsonObject { put("sdp", answer(params.getValue("sdp").jsonPrimitive.content)) }
            "voice.resume" -> buildJsonObject {
                put("state", buildJsonObject { put("state", "live"); put("seq", seq); put("muted", false) })
                val after = params.getValue("seq").jsonPrimitive.content.toLong()
                put("events", buildJsonArray { sent.filter { it.getValue("seq").jsonPrimitive.content.toLong() > after }.forEach(::add) })
            }
            "voice.stop" -> { hangUp(); JsonPrimitive(true) }
            "voice.watch" -> buildJsonObject { put("active", watch != null); put("awaited", 1); put("scope", "mine"); put("seq", watchSeq); put("news", buildJsonArray { news.forEach(::add) }); put("wake", true) }
            "voice.watched" -> { news.clear(); JsonPrimitive(true) }
            "voice.unwatch" -> { watch = null; JsonPrimitive(true) }
            "live.list" -> live("idle")
            "sessions.list" -> Json.parseToJsonElement("""{"sessions":[{"agent":"Claude","id":"s1","title":"Тестове на количката"}]}""")
            else -> JsonNull
        }
    }

    fun command(what: String) {
        val value = what.substringAfter(':', "")
        when (what.substringBefore(':')) {
            "state" -> say { put("type", "state"); put("state", value); put("muted", false) }
            "off" -> say { put("type", "state"); put("state", "off"); put("reason", value) }
            "watch" -> {
                watch = "watch-${System.nanoTime()}"
                watchSeq = 0
                say { put("type", "state"); put("state", "off"); put("reason", "watch"); put("watch", buildJsonObject { put("id", watch); put("awaited", 1); put("scope", "mine") }) }
                say { put("type", "close") }
                scope.launch { hangUp() }
            }
            "news", "over" -> {
                val item = buildJsonObject { put("kind", "finished"); put("title", value) }
                if (what != "over") news += item
                events.tryEmit(LinkEvent(peer.id, "voice-watch", buildJsonObject {
                    put("watch", watch); put("seq", ++watchSeq)
                    if (what == "over") { put("type", "over"); put("reason", "timeCap"); watch = null }
                    else { put("type", "news"); put("items", buildJsonArray { add(item) }); put("wake", true) }
                }))
            }
            "cue" -> say { put("type", "cue"); put("cue", value) }
            "event" -> say { (Json.parseToJsonElement(value) as JsonObject).forEach { (k, v) -> put(k, v) } }
            "offer" -> say { put("type", "offer-wanted"); put("request", System.nanoTime()) }
            "close" -> { say { put("type", "close") } }
            "drop" -> scope.launch { hangUp() }
            "linkdown" -> nodes.value = node(false)
            "linkup" -> nodes.value = node(true)
            "fail" -> fail = value
            "live" -> events.tryEmit(LinkEvent(peer.id, "live", live(value)))
        }
    }

    private fun live(status: String) = Json.parseToJsonElement("""[{"agent":"Claude","id":"s1","name":"","status":"$status"}]""")

    private fun say(build: JsonObjectBuilder.() -> Unit) {
        val event = buildJsonObject { put("conversation", conversation); put("seq", ++seq); build() }
        sent += event
        if (nodes.value.single().online) events.tryEmit(LinkEvent(peer.id, "voice", event))
    }

    private suspend fun hangUp() = withContext(rtc().dispatcher) { far?.dispose(); far = null }

    private suspend fun answer(offer: String): String = withContext(rtc().dispatcher) {
        far?.dispose()
        val factory = rtc().factory
        var candidates = 0
        val pc = factory.createPeerConnection(PeerConnection.RTCConfiguration(emptyList()), object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate) { candidates++ }
            override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) { (receiver.track() as? AudioTrack)?.setEnabled(false) }
            override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
            override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
            override fun onAddStream(stream: MediaStream) = Unit
            override fun onRemoveStream(stream: MediaStream) = Unit
            override fun onDataChannel(channel: DataChannel) = Unit
            override fun onRenegotiationNeeded() = Unit
        })!!
        far = pc
        pc.addTrack(factory.createAudioTrack("far", factory.createAudioSource(MediaConstraints())), listOf("far"))
        wait { pc.setRemoteDescription(it, SessionDescription(SessionDescription.Type.OFFER, offer)) }
        val made = wait { pc.createAnswer(it, MediaConstraints()) }!!
        wait { pc.setLocalDescription(it, made) }
        repeat(20) { if (candidates == 0) delay(50) }
        delay(100)
        pc.localDescription.description
    }

    private suspend fun wait(call: (SdpObserver) -> Unit): SessionDescription? = suspendCancellableCoroutine { next ->
        call(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) = next.resume(sdp)
            override fun onSetSuccess() = next.resume(null)
            override fun onCreateFailure(error: String?) = error("create: $error")
            override fun onSetFailure(error: String?) = error("set: $error")
        })
    }

    companion object {
        private const val TAG = "VoiceLoopback"
        val peer = Peer("0".repeat(64), "0".repeat(64), "Studio PC", "desktop")
    }
}
