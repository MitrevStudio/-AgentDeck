package com.mitrevstudio.agentdeck.voice.audio

import android.content.Context
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import com.mitrevstudio.agentdeck.voice.core.AudioCall
import com.mitrevstudio.agentdeck.voice.core.AudioCallFactory
import com.mitrevstudio.agentdeck.voice.core.AudioCallListener
import com.mitrevstudio.agentdeck.voice.core.AudioFault
import com.mitrevstudio.agentdeck.voice.core.Levels
import com.mitrevstudio.agentdeck.voice.core.PathWatch
import com.mitrevstudio.agentdeck.voice.core.SilenceWatch
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.AudioTrackSink
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.AudioDeviceModule
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private const val TAG = "VoiceRtc"

/**
 * WebRTC for the whole life of the process. The factory with its audio module takes 0.5-0.8 s to make on an older
 * phone, so it is made once, ahead of the first tap ([prewarm]), and serves every connection; it holds no microphone
 * by itself. All WebRTC calls are made on one thread of ours: never the main one, and never two at a time.
 */
class WebRtc(context: Context) : AudioCallFactory {
    private val context = context.applicationContext
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "voice-rtc") }
    internal val dispatcher = executor.asCoroutineDispatcher()

    /** Of whichever connection is on: there is one microphone and one conversation. */
    internal val input = Levels(SystemClock::elapsedRealtime)
    @Volatile internal var onFault: ((AudioFault) -> Unit)? = null
    @Volatile internal var watch: SilenceWatch? = null

    /** The system's word: it gives this app silence instead of the microphone. Other apps' recordings are listed too. */
    internal fun silenced(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
        runCatching { context.getSystemService(AudioManager::class.java).activeRecordingConfigurations
            .any { it.clientAudioSource == MediaRecorder.AudioSource.VOICE_COMMUNICATION && it.isClientSilenced } }.getOrDefault(false)

    internal val factory: PeerConnectionFactory by lazy {
        val t0 = SystemClock.elapsedRealtime()
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(this.context).createInitializationOptions())
        val adm = audioModule()
        PeerConnectionFactory.builder().setAudioDeviceModule(adm).createPeerConnectionFactory()
            .also { Log.i(TAG, "factory ready in ${SystemClock.elapsedRealtime() - t0} ms") }
    }

    fun prewarm() = executor.execute { runCatching { factory }.onFailure { Log.w(TAG, "prewarm failed: ${it.javaClass.simpleName}") } }

    internal fun later(block: () -> Unit) = executor.execute { runCatching(block) }

    override fun create(listener: AudioCallListener): AudioCall = WebRtcCall(this, listener)

    private fun audioModule(): AudioDeviceModule = JavaAudioDeviceModule.builder(context)
        .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
        // The phone's own canceller where it has one; otherwise WebRTC's (asked for in the track's constraints).
        .setUseHardwareAcousticEchoCanceler(JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
        .setUseHardwareNoiseSuppressor(JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
        .setSamplesReadyCallback { s ->
            val data = ByteBuffer.wrap(s.data)
            input.accept(data, s.data.size / 2)
            watch?.accept(data)
        }
        .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
            override fun onWebRtcAudioRecordInitError(message: String?) = fault("record init", AudioFault.MICROPHONE)
            override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode?, message: String?) = fault("record start $code", AudioFault.MICROPHONE)
            override fun onWebRtcAudioRecordError(message: String?) = fault("record", AudioFault.MICROPHONE)
        })
        .setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
            override fun onWebRtcAudioTrackInitError(message: String?) = fault("playback init", AudioFault.PLAYBACK)
            override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode?, message: String?) = fault("playback start $code", AudioFault.PLAYBACK)
            override fun onWebRtcAudioTrackError(message: String?) = fault("playback", AudioFault.PLAYBACK)
        })
        .createAudioDeviceModule()

    private fun fault(what: String, fault: AudioFault) {
        Log.w(TAG, "audio fault: $what")
        onFault?.invoke(fault)
    }
}

/**
 * One connection with OpenAI's Live API. The offer goes to the computer, which has the key; the answer comes back
 * from it. Nothing here talks to OpenAI over HTTP. The service wants the `oai-events` channel in the offer, though
 * the computer has the events on its own socket: it stays unused.
 */
private class WebRtcCall(private val rtc: WebRtc, private val listener: AudioCallListener) : AudioCall {
    private val output = Levels(SystemClock::elapsedRealtime)
    private val sink = AudioTrackSink { data, bits, _, channels, frames, _ -> if (bits == 16) output.accept(data, channels * frames) }

    private var source: AudioSource? = null
    @Volatile private var track: AudioTrack? = null
    private var peer: PeerConnection? = null
    private var channel: DataChannel? = null
    private var remote: AudioTrack? = null
    @Volatile private var micOn = false
    @Volatile private var playing = true
    @Volatile private var closed = false

    private val gathered = CompletableDeferred<Unit>()
    @Volatile private var candidates = 0
    @Volatile private var lastCandidateAt = 0L
    private val watch = SilenceWatch(SystemClock::elapsedRealtime, rtc::silenced) { if (!closed) listener.onDeaf(it) }
    private var pathJob: Job? = null
    private val fault: (AudioFault) -> Unit = { if (!closed) listener.onFault(it) }

    override suspend fun offer(micOn: Boolean, free: suspend () -> Unit): String = withContext(rtc.dispatcher) {
        this@WebRtcCall.micOn = micOn
        check(!closed) { "closed" }
        rtc.onFault = fault
        rtc.watch = watch
        watch.open(micOn)
        val constraints = MediaConstraints().apply {
            for (name in listOf("googEchoCancellation", "googNoiseSuppression", "googAutoGainControl", "googHighpassFilter")) {
                mandatory.add(MediaConstraints.KeyValuePair(name, "true"))
            }
        }
        val audioSource = rtc.factory.createAudioSource(constraints).also { source = it }
        // Silent before it is part of anything: not a moment of a muted microphone leaves the phone.
        val mic = rtc.factory.createAudioTrack("mic", audioSource).also { it.setEnabled(this@WebRtcCall.micOn); track = it }
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            // From Wi-Fi to mobile data without a new session, where the service lets the path move.
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            // The way is asked after twice a second (a hundred bytes; else every 2.5 s), so that a dead one shows soon
            // and one lost answer means nothing: see PathWatch. Not writable after 3 s without an answer, not 5.
            stableWritableConnectionPingIntervalMs = 500
            iceUnwritableTimeMs = 3_000
        }
        val pc = checkNotNull(rtc.factory.createPeerConnection(config, observer)) { "no peer connection" }
        peer = pc
        pc.addTrack(mic, listOf("voice"))
        channel = pc.createDataChannel("oai-events", DataChannel.Init().apply { ordered = true })
        val offer = pc.create()
        free() // the next step opens the microphone
        check(!closed) { "closed" }
        pc.set { setLocalDescription(it, offer) }
        gather()
        check(!closed) { "closed" }
        checkNotNull(pc.localDescription?.description) { "no local description" }.also { check(candidates > 0) { "no candidates" } }
    }

    /**
     * No STUN, so the candidates are the phone's own addresses: there within tens of milliseconds. Gathering that goes
     * on never says it is complete, so a short quiet after the first ones counts as the end of them.
     */
    private suspend fun gather() {
        withTimeoutOrNull(GATHER_MS) {
            while (!gathered.isCompleted && !closed) {
                delay(10)
                if (candidates > 0 && SystemClock.elapsedRealtime() - lastCandidateAt > GATHER_QUIET_MS) break
            }
        }
    }

    override suspend fun answer(sdp: String) = withContext(rtc.dispatcher) {
        val pc = peer ?: return@withContext
        if (closed) return@withContext
        pc.set { setRemoteDescription(it, SessionDescription(SessionDescription.Type.ANSWER, sdp)) }
        if (closed) return@withContext
        remote = pc.receivers.firstNotNullOfOrNull { it.track() as? AudioTrack }?.also {
            it.setEnabled(playing)
            it.addSink(sink)
        }
        watchPath(pc)
    }

    private fun watchPath(pc: PeerConnection) {
        val path = PathWatch()
        pathJob = CoroutineScope(rtc.dispatcher).launch {
            while (isActive && !closed) {
                delay(PathWatch.EVERY_MS)
                if (closed || peer !== pc) return@launch
                if (pc.connectionState() != PeerConnection.PeerConnectionState.CONNECTED) continue
                val report = suspendCancellableCoroutine { next -> pc.getStats { next.resume(it) } }
                if (closed) return@launch
                val (life, asked) = counted(report)
                path.sample(SystemClock.elapsedRealtime(), life, asked)?.let { listener.onSilence(it) }
            }
        }
    }

    /** Everything that came, and the checks that went out. */
    private fun counted(report: RTCStatsReport): Pair<Long, Long> {
        var life = 0L
        var asked = 0L
        for (s in report.statsMap.values) {
            fun count(name: String) = (s.members[name] as? Number)?.toLong() ?: 0L
            when (s.type) {
                "transport" -> life += count("packetsReceived")
                "candidate-pair" -> { life += count("responsesReceived") + count("requestsReceived"); asked += count("requestsSent") }
            }
        }
        return life to asked
    }

    // On the owner's thread: the tracks may be gone by the time a tap arrives.
    override fun setMic(on: Boolean) {
        micOn = on
        watch.open(on)
        rtc.later { if (!closed) track?.setEnabled(micOn) }
    }

    override fun setPlayback(on: Boolean) {
        playing = on
        rtc.later { if (!closed) remote?.setEnabled(playing) }
    }

    override fun outputLevel(): Float = if (playing) output.now() else 0f
    override fun inputLevel(): Float = if (micOn) rtc.input.now() else 0f

    override suspend fun close() {
        closed = true
        pathJob?.cancel()
        withContext(NonCancellable + rtc.dispatcher) {
            val pc = peer ?: return@withContext dropSource()
            peer = null
            if (rtc.onFault === fault) rtc.onFault = null
            if (rtc.watch === watch) rtc.watch = null
            runCatching { remote?.removeSink(sink) }
            remote = null
            runCatching { channel?.close(); channel?.dispose() }
            channel = null
            runCatching { pc.close() }
            runCatching { pc.dispose() } // the senders' tracks with it
            track?.let { runCatching { it.dispose() } }
            track = null
            dropSource()
            Log.i(TAG, "closed")
        }
    }

    private fun dropSource() {
        runCatching { source?.dispose() }
        source = null
    }

    private val observer = object : PeerConnection.Observer {
        private var ice = "new"
        private var connection = "new"
        private fun tell() { if (!closed) listener.onState(ice, connection) }

        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            ice = state.name.lowercase()
            Log.i(TAG, "ice $ice")
            tell()
        }
        override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
            connection = state.name.lowercase()
            Log.i(TAG, "connection $connection")
            tell()
        }
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
            if (state == PeerConnection.IceGatheringState.COMPLETE) gathered.complete(Unit)
        }
        override fun onIceCandidate(candidate: IceCandidate) {
            lastCandidateAt = SystemClock.elapsedRealtime()
            candidates++
        }
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onDataChannel(channel: DataChannel) = Unit
        override fun onRenegotiationNeeded() = Unit
        override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) = Unit
    }

    private companion object {
        const val GATHER_MS = 1_500L
        const val GATHER_QUIET_MS = 50L
    }
}

private suspend fun PeerConnection.create(): SessionDescription = suspendCancellableCoroutine { next ->
    createOffer(object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) = next.resume(sdp)
        override fun onCreateFailure(error: String?) = next.resumeWithException(IllegalStateException("createOffer"))
        override fun onSetSuccess() = Unit
        override fun onSetFailure(error: String?) = Unit
    }, MediaConstraints().apply { mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true")) })
}

private suspend fun PeerConnection.set(call: PeerConnection.(SdpObserver) -> Unit): Unit = suspendCancellableCoroutine { next ->
    call(object : SdpObserver {
        override fun onSetSuccess() = next.resume(Unit)
        override fun onSetFailure(error: String?) = next.resumeWithException(IllegalStateException("setDescription"))
        override fun onCreateSuccess(sdp: SessionDescription) = Unit
        override fun onCreateFailure(error: String?) = Unit
    })
}
