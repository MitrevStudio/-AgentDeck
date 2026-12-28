package com.mitrevstudio.agentdeck.voice.core

import com.mitrevstudio.agentdeck.voice.link.LinkEvent
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.util.TreeMap

/**
 * One conversation at a time, from the tap to the last sound (docs/DESIGN.md 2 and 3).
 *
 * Everything runs on [scope], whose dispatcher must have a single thread: the public functions may be called from
 * anywhere and only post. What belongs to one conversation lives in a [Call]; every callback asks whether its call is
 * still the current one (and its peer connection still the call's), so nothing late can revive or leak one.
 *
 * The microphone: taken from the wake word before a call opens it, and given back only when the call's connection is
 * really closed. A new start waits for the end of the last one.
 *
 * No path may leave a billed session behind: whoever gives up a `voice.start` under way still waits for its answer
 * and stops what it made, and a stop the link could not carry is sent when the link is back.
 *
 * Between conversations there may be a [Watch]: nothing is open anywhere but the link, and the computer sends word
 * when a session has an answer. That word starts a conversation, which tells it; when none can be started the phone
 * tells it itself. A watch belongs to the conversation that goes on from it only once that one can be heard: until
 * then its news is this phone's to tell, and none of it is dropped before somebody did.
 */
class ConversationController(
    private val scope: CoroutineScope,
    private val mesh: MeshClient,
    private val conditions: Conditions,
    private val calls: AudioCallFactory,
    private val audio: AudioSession,
    private val feedback: Feedback,
    private val awake: Awake,
    private val store: WatchStore,
    private val clock: () -> Long,
    /** States and times only: never a name, an address or a word of the conversation. */
    private val log: (String) -> Unit = {},
) {
    private val _state = MutableStateFlow(VoiceState())
    val state: StateFlow<VoiceState> = _state.asStateFlow()

    private inner class Call(val node: String, val from: Watch?) {
        val scope = CoroutineScope(this@ConversationController.scope.coroutineContext + SupervisorJob(this@ConversationController.scope.coroutineContext.job))
        val tappedAt = clock()
        var conversation: String? = null
        /** The phone was locked when this was asked for; and was unlocked since. */
        var locked = false
        var unlocked = false
        /** The computer has taken the word of it. */
        var unlockTold = false

        @Volatile var audio: AudioCall? = null
        /** The end of the connections before it: the microphone is free after this. */
        var closing: Job? = null
        /** Counts the peer connections of this call. */
        var epoch = 0
        var ice = "new"
        var connection = "new"
        var connected = false
        var ducked = false
        var graceJob: Job? = null
        /** Nothing comes from the other side (PathWatch), whatever the connection still calls itself. */
        var quiet = false
        /** Until when a disconnect is the network's doing, not a passing weakness. */
        var shakyUntil = Long.MIN_VALUE
        /** Opens the microphone once the sound that invites to speak is over. */
        var micJob: Job? = null
        var focusJob: Job? = null
        var repairJob: Job? = null
        var offerJob: Job? = null
        var wanted: JsonElement? = null
        /** The computer's request that the present connection answers; null: the first offer. */
        var request: JsonElement? = null
        /** Only a connection the computer has answered, and that was not closed here, is reported to it. */
        var reportable = false

        /** Whether the computer has the session going: LIVE or STANDBY once it said so. */
        var remote: Phase? = null
        val ready = CompletableDeferred<Unit>()

        /** The last event applied; null: unknown, the next one is taken as it comes. */
        var seq: Long? = 0
        val waiting = TreeMap<Long, JsonObject>()
        /** Events that came before the answer to `voice.start` named the conversation. */
        val early = ArrayList<JsonObject>()

        var linkDown = false
        var linkJob: Job? = null
        var resumeJob: Job? = null

        /** What the computer was last told; null: not known, tell it again. */
        var mutedThere: Boolean? = null
        var peerThere: String? = null
        var syncJob: Job? = null

        var workJob: Job? = null
        var ticked = false
        /** Something came from the computer since the last tick: it is still at it. */
        var heardFrom = false
        var confirmJob: Job? = null
    }

    /** One watch of this phone at [node]. Only what is asked of the computer runs on [scope]; telling outlives it. */
    private inner class Watch(val node: String, val id: String) {
        val scope = CoroutineScope(this@ConversationController.scope.coroutineContext + SupervisorJob(this@ConversationController.scope.coroutineContext.job))
        /** The last event known of; null: none yet. */
        var seq: Long? = null
        /** What nobody has told yet. */
        val news = ArrayList<Untold>()
        /** False: the computer has woken this phone often enough, it is to be told here. */
        var mayWake = true
        /** The news up to here was told by the phone, and the computer knows it was. */
        var told = 0L
        var toldThere = 0L
        var waking: Job? = null
        var telling: Job? = null
        var asking: Job? = null
        var askAgain = false
        var linkJob: Job? = null
    }

    /** [seq]: the event it came in, last. */
    private class Untold(var seq: Long, val news: News)
    private class Start(val takeover: Boolean, val woken: Boolean)

    @Volatile private var call: Call? = null
    private var watch: Watch? = null
    /** The watch of a conversation that broke off: the computer keeps it while its news was not told. Asked about. */
    private var givenAway: SavedWatch? = null
    private var ending: Job? = null
    /** Asked for while the last one was still ending. */
    private var startAfterEnd: Start? = null
    private var talking: Job? = null
    private var telling: Job? = null
    private var held = false

    /** Conversations that must be stopped there and are not known to be; kept until the link carries it. */
    private val unstopped = LinkedHashMap<String, String>()
    private val stopping = HashMap<String, Job>()
    private val ended = ArrayDeque<String>()
    /** The same for watches: to be ended there; over, so that late word of them means nothing. */
    private val unwatched = LinkedHashMap<String, String>()
    private val watchesOver = ArrayDeque<String>()

    init {
        store.watch?.let { saved -> scope.launch { if (call == null && watch == null) beOnWatch(Watch(saved.node, saved.id)) } }
        scope.launch { mesh.events.collect(::onEvent) }
        scope.launch {
            var before = emptyMap<String, Triple<Boolean, String, Boolean>>()
            mesh.nodes.collect { nodes ->
                val now = nodes.associate { it.id to Triple(it.online, it.via, it.direct) }
                for ((id, link) in now) if (before[id] != link) onLink(id, link.first)
                val c = call
                watch?.let { if (it.node in before && it.node !in now) watchOver(it, Problem.UNPAIRED) }
                if (c != null && c.conversation != null && c.node in before && c.node !in now) {
                    finish(c, Problem.UNPAIRED)
                }
                before = now
            }
        }
    }

    // ---------- what the user does ----------

    /** The one button: start, mute, unmute; take over when another place has the conversation. */
    fun tap() = post {
        val s = _state.value
        when {
            call == null -> begin(takeover = s.canTakeOver)
            held -> regain()
            else -> setMuted(!s.muted)
        }
    }

    /** A headset's "play": starts or opens the microphone, and never the other way round. */
    fun play() = post {
        when {
            call == null -> begin(takeover = _state.value.canTakeOver)
            held -> regain()
            else -> setMuted(false)
        }
    }

    /** A headset's "pause": only ever silences. */
    fun pause() = post { if (call != null) setMuted(true) }

    fun start() = post { if (call == null) begin(takeover = false) else if (_state.value.muted) setMuted(false) }

    /** The long press ends, and never does anything else: with nothing to end it still answers, for whoever does not look. */
    fun hold() = post {
        startAfterEnd = null
        val c = call
        when {
            c != null -> finish(c)
            _state.value.phase == Phase.ENDING -> Unit // its sound was just heard
            else -> { hush(); givenAway = null; stopWatching(); _state.value = VoiceState(); feedback.cue(Cue.ENDED) }
        }
    }

    /** The phone was unlocked: a conversation that began on a locked one may now do everything. */
    fun unlocked() = post { call?.let(::seeLock) }

    private fun seeLock(c: Call) {
        if (!c.locked || c.unlockTold) return
        if (!c.unlocked) {
            if (conditions.locked) return
            c.unlocked = true
            log("unlocked")
        }
        sync(c)
    }

    /**
     * Looks for itself as well: Android's word of an unlock may come while the phone still counts as locked, and does
     * not come at all when the lock ends behind a screen shown over it, as ours is. Goes on until the computer has
     * taken it: a report that a poor link swallowed is made again.
     */
    private fun watchLock(c: Call) {
        if (c.locked) c.scope.launch { while (isActive && !c.unlockTold) { delay(LOCK_LOOK_MS); seeLock(c) } }
    }

    private fun regain() { if (audio.regain()) hold(false) else feedback.cue(Cue.FAILED) }

    fun end() = post {
        startAfterEnd = null
        val c = call
        when {
            c != null -> finish(c)
            watch != null -> { hush(); stopWatching(); _state.value = VoiceState(); feedback.cue(Cue.ENDED) }
            _state.value.phase == Phase.ERROR -> { hush(); _state.value = VoiceState() }
        }
    }

    /** From time to time during a watch, for a link that died in silence: is it there, and was there any news? */
    fun check() {
        if (_state.value.watching) awake.stay(CHECK_MS) // before the alarm that called lets the processor go
        post {
            val w = watch
            if (w == null || call != null) return@post
            mesh.retryNow()
            ask(w)
        }
    }

    /** What carried the conversation is gone. Ends it, and leaves what is said and shown about the last one alone. */
    fun quit() = post { startAfterEnd = null; call?.let(::finish) }

    // ---------- what the phone does ----------

    /** Another app took the sound, or gave it back. */
    fun audioFocus(mine: Boolean, forGood: Boolean = false) = post {
        val c = call ?: return@post
        hold(!mine)
        // Nobody will give it back by itself: a conversation on hold is not kept (and paid for) for long.
        if (!mine && forGood && c.focusJob?.isActive != true) c.focusJob = c.scope.launch { delay(FOCUS_LIMIT_MS); finish(c, Problem.SOUND_TAKEN) }
    }

    /** The default network changed (the link's own redial is the caller's). The old audio path is dead sooner than ICE admits it. */
    fun networkChanged() = post {
        if (watch != null) awake.stay(RELINK_MS)
        val c = call ?: return@post
        c.shakyUntil = clock() + SHAKY_MS
        if (!c.ready.isCompleted) return@post
        if (!c.connected) { if (!_state.value.reconnecting) repairing(c); return@post armGrace(c, NETWORK_GRACE_MS) }
        if (!_state.value.reconnecting) return@post
        // Back before the connection noticed: if it still stands in a while, it lives.
        c.graceJob?.cancel()
        c.graceJob = c.scope.launch { delay(NETWORK_GRACE_MS); if (c.connected && _state.value.reconnecting) soundIsBack(c) }
    }

    /** No network at all: the audio is certainly gone, seconds before the connection says so. */
    fun networkLost() = post {
        val c = call ?: return@post
        c.shakyUntil = clock() + SHAKY_MS
        if (c.ready.isCompleted && !_state.value.reconnecting) repairing(c)
    }

    /** For the screen: the assistant's voice and the user's, now. */
    fun levels(): Pair<Float, Float> {
        val a = call?.audio ?: return 0f to 0f
        val s = _state.value
        return a.outputLevel() to if (s.muted || s.held || s.deaf) 0f else a.inputLevel()
    }

    fun refused(problem: Problem) = post { if (call == null) fail(problem) }

    // ---------- start ----------

    /** [woken]: by the news of the watch, with nobody at the phone perhaps. */
    private fun begin(takeover: Boolean, woken: Boolean = false) {
        if (ending?.isActive == true) {
            val before = startAfterEnd
            startAfterEnd = Start(takeover || before?.takeover == true, woken && before?.woken != false)
            return
        }
        hush()
        feedback.hush() // a session's news too: the user has the word
        val home = conditions.home
        val problem = when {
            conditions.lockedOut -> Problem.LOCKED // here, so that no way to a start goes around it
            conditions.keysUnreadable -> Problem.KEYS_UNREADABLE
            home == null -> Problem.NOT_PAIRED
            !conditions.microphoneAllowed -> Problem.NO_MICROPHONE_PERMISSION
            woken && !conditions.mayListen -> Problem.OPEN_THE_APP
            !conditions.networkUp -> Problem.NO_NETWORK
            else -> null
        }
        if (problem != null || home == null) { fail(problem ?: Problem.NOT_PAIRED); return }
        held = false
        givenAway = null
        if (watch?.node != home) stopWatching() // the computer to talk to was changed
        val from = watch
        val c = Call(home, from)
        call = c
        from?.linkJob?.cancel() // the start has its own wait for the link
        _state.value = VoiceState(Phase.CONNECTING)
        val opening = if (woken) Cue.WAKE else Cue.CONNECTING
        feedback.cue(opening)
        log(if (woken) "woken" else "connecting")
        c.scope.launch { connect(c, takeover, opening) }
        // Waiting that lasts is heard: while connecting, and later while the audio is being made anew.
        c.scope.launch {
            while (true) {
                delay(WAIT_TICK_MS)
                val s = _state.value
                if (!held && (s.phase == Phase.CONNECTING || s.reconnecting)) feedback.cue(Cue.TICK)
            }
        }
    }

    private suspend fun connect(c: Call, takeover: Boolean, opening: Cue) {
        try {
            // The phone's sound, the offer and the link are waited for together. Only the opening of the microphone
            // needs the first.
            val sound = c.scope.async {
                // A headset closes its music path when its voice path is asked for, and the sound that is on it is cut.
                if (audio.bluetooth) delay(Synth.lengthMs(opening))
                runCatching { audio.acquire() }
            }
            val offer = c.scope.async { runCatching { openPeer(c) { if (!sound.await().getOrThrow()) throw Trouble(Problem.PHONE_CALL) } } }
            if (!sound.await().getOrThrow()) return finish(c, Problem.PHONE_CALL)
            waitOnline(c)
            // What is still to be stopped there goes first, or it would stop the new one, or stand in its way.
            for ((id, node) in unstopped.toMap()) if (node == c.node) stopThere(node, id)
            stopping.values.toList().forEach { withTimeoutOrNull(STOP_FIRST_MS) { it.join() } }
            val sdp = offer.await().getOrThrow()
            val epoch = c.epoch
            val muted = silent
            c.locked = conditions.locked
            watchLock(c)
            log("offer after ${clock() - c.tappedAt} ms")
            val answer = requestStart(c, Wire.start(sdp, muted, conditions.locale, audio.output, takeover, conditions.watchAfterS, conditions.brief, c.from?.id, c.locked))
            c.mutedThere = muted
            adopt(c, answer.text("conversation"))
            log("answer after ${clock() - c.tappedAt} ms")
            // Nothing is heard before the answer is applied: a headset's voice link still opening would cut the first word.
            audio.settled()
            if (c.epoch == epoch) {
                withTimeout(ANSWER_MS) { c.audio?.answer(answer.text("sdp")) }
                c.reportable = true
            }
            sync(c) // at once: the computer gives a phone it hears nothing from 20 s
            if (withTimeoutOrNull(READY_MS) { c.ready.await() } == null) {
                finish(c, if (c.connected) Problem.FAILED else Problem.AUDIO_FAILED)
            }
        } catch (e: Exception) {
            if (e is CancellationException && e !is TimeoutCancellationException) throw e
            if (call !== c) return
            log("start failed: ${(e as? LinkException)?.code ?: e.javaClass.simpleName}")
            when (e) {
                is Trouble -> finish(c, e.problem)
                is LinkException -> Wire.problemOf(e).let { finish(c, it, if (it == Problem.FAILED) e.message.orEmpty() else "") }
                else -> finish(c, Problem.AUDIO_FAILED)
            }
        }
    }

    private class Trouble(val problem: Problem) : Exception()

    private suspend fun waitOnline(c: Call) {
        fun up() = mesh.nodes.value.any { it.id == c.node && it.online }
        if (up()) return
        mesh.retryNow()
        if (withTimeoutOrNull(ONLINE_MS) { mesh.nodes.first { list -> list.any { it.id == c.node && it.online } } } != null) return
        val node = mesh.nodes.value.firstOrNull { it.id == c.node }
        throw Trouble(
            when {
                node?.outdated == true -> Problem.OUTDATED
                node == null || node.error.isEmpty() -> Problem.COMPUTER_OFFLINE
                else -> Wire.problemOf(LinkException(node.error, "")).let { if (it == Problem.FAILED) Problem.COMPUTER_OFFLINE else it }
            },
        )
    }

    /** Outlives the call: a start given up half way is still waited for, and what it made is stopped. */
    private suspend fun requestStart(c: Call, params: JsonObject): JsonObject {
        // A stop of "whatever there is" that still could not be sent must not come after this.
        if (unstopped[""] == c.node) { unstopped -= ""; stopping[""]?.cancel() }
        val request = scope.async { runCatching { mesh.call(c.node, "voice.start", params, START_MS) } }
        try {
            val answer = request.await().getOrThrow().obj()
            if (answer == null || answer.text("conversation").isEmpty() || answer.text("sdp").isEmpty()) {
                answer?.text("conversation")?.takeIf { it.isNotEmpty() }?.let { stopThere(c.node, it) }
                throw Trouble(Problem.FAILED)
            }
            return answer
        } catch (e: LinkException) {
            // No answer is not a no: there may be a conversation whose name never came.
            if (e.code in UNANSWERED) stopThere(c.node, "")
            throw e
        } catch (e: CancellationException) {
            stopThere(c.node, "")
            scope.launch {
                request.await().getOrNull().obj()?.text("conversation")?.takeIf { it.isNotEmpty() }?.let { stopThere(c.node, it) }
            }
            throw e
        }
    }

    private fun adopt(c: Call, conversation: String) {
        c.conversation = conversation
        val early = c.early.toList()
        c.early.clear()
        for (e in early) if (e.text("conversation") == conversation) take(c, e) else orphan(c.node, e)
        // The link may have gone while the answer was on its way.
        if (mesh.nodes.value.none { it.id == c.node && it.online }) linkDown(c)
    }

    private suspend fun openPeer(c: Call, free: suspend () -> Unit = {}): String {
        val epoch = ++c.epoch
        c.reportable = false
        c.graceJob?.cancel()
        c.connected = false
        c.quiet = false
        c.ice = "new"
        c.connection = "new"
        drop(c)
        c.closing?.join()
        currentCoroutineContext().ensureActive()
        val fresh = calls.create(object : AudioCallListener {
            override fun onState(ice: String, connection: String) {
                post { if (call === c && c.epoch == epoch) audioState(c, ice, connection) }
            }
            override fun onFault(fault: AudioFault) {
                post {
                    if (call !== c || c.epoch != epoch) return@post
                    finish(c, if (fault == AudioFault.MICROPHONE) Problem.MICROPHONE_FAILED else Problem.AUDIO_FAILED)
                }
            }
            override fun onDeaf(deaf: Boolean) { post { if (call === c && c.epoch == epoch) deafness(c, deaf) } }
            override fun onSilence(silent: Boolean) { post { if (call === c && c.epoch == epoch) silence(c, silent) } }
        })
        c.audio = fresh
        fresh.setPlayback(!(c.ducked || held))
        c.micJob?.cancel()
        // The microphone is silent until the sound that says "speak" is over (invite).
        return withTimeout(OFFER_MS) { fresh.offer(false, free) }
    }

    /** Closes the connection of now, outside the call's own scope: whoever comes next can wait for [Call.closing]. */
    private fun drop(c: Call) {
        val old = c.audio ?: return
        c.audio = null
        c.micJob?.cancel()
        old.setMic(false)
        old.setPlayback(false)
        val before = c.closing
        c.closing = scope.launch {
            before?.join()
            try { old.close() } catch (e: Exception) { log("close failed: ${e.javaClass.simpleName}") }
        }
    }

    private fun checkReady(c: Call) {
        val remote = c.remote ?: return
        if (!c.connected || c.ready.isCompleted) return
        c.ready.complete(Unit)
        // From here on the assistant tells the news: the watch is this conversation's.
        c.from?.let { letGo(it) }
        log("audio after ${clock() - c.tappedAt} ms")
        _state.update { it.copy(phase = remote, reconnecting = false) }
        invite(c, Cue.LISTENING)
        if (c.quiet) { c.quiet = false; silence(c, true) }
    }

    /**
     * "Speak": the sound first and the microphone right after it, or the assistant hears the phone chirp. Muted, only
     * a reminder of that. While the user is speaking the microphone stays as it is.
     */
    private fun invite(c: Call, cue: Cue) {
        val inviting = c.micJob?.isActive == true
        if (!inviting || cue != Cue.LISTENING || silent) c.micJob?.cancel()
        if (held) return applySilence(c)
        if (_state.value.muted) { applySilence(c); return feedback.cue(Cue.MUTED) }
        if (inviting && cue == Cue.LISTENING) return // the link and the sound came back together
        val busy = (c.audio?.inputLevel() ?: 0f) > Levels.SPEAKING
        feedback.cue(cue, ducked = busy)
        if (busy) return applySilence(c)
        c.audio?.setMic(false)
        c.micJob = c.scope.launch { delay(CUE_GUARD_MS); applySilence(c) }
    }

    private fun soundIsBack(c: Call) {
        c.repairJob?.cancel()
        _state.update { it.copy(reconnecting = false) }
        invite(c, Cue.LISTENING)
        log("audio is back")
    }

    /** Said aloud although the session is on: the microphone gives nothing, so it cannot hear this either. */
    private fun deafness(c: Call, deaf: Boolean) {
        if (_state.value.deaf == deaf || (deaf && silent)) return
        _state.update { it.copy(deaf = deaf) }
        log(if (deaf) "the microphone gives nothing" else "the microphone is back")
        if (!deaf) { hush(); return invite(c, Cue.LISTENING) }
        feedback.cue(Cue.FAILED)
        speak(Phrase.Trouble(Problem.MICROPHONE_SILENT))
    }

    // ---------- the audio connection ----------

    private fun audioState(c: Call, ice: String, connection: String) {
        c.quiet = false
        c.ice = ice
        c.connection = connection
        // The two do not change together: one bad word is enough, or the late one passes for a return.
        val up = ice !in BAD && connection !in BAD && (connection == "connected" || ice == "connected" || ice == "completed")
        val was = c.connected
        c.connected = up
        if (up) {
            c.graceJob?.cancel()
            if (c.ready.isCompleted && _state.value.reconnecting) soundIsBack(c)
            checkReady(c)
        } else if (connection == "failed" || ice == "failed" || connection == "closed") {
            audioLost(c)
        } else if (was && (connection == "disconnected" || ice == "disconnected")) {
            val network = clock() < c.shakyUntil
            armGrace(c, if (network) NETWORK_GRACE_MS else DISCONNECTED_GRACE_MS)
            if (network && c.ready.isCompleted && !_state.value.reconnecting) repairing(c)
        }
        sync(c)
    }

    /** What came is counted (PathWatch): a dead way is known seconds before the connection's own word of it. */
    private fun silence(c: Call, silent: Boolean) {
        if (c.quiet == silent) return
        c.quiet = silent
        if (!c.ready.isCompleted) return // checkReady looks
        if (!silent) return audioBack(c)
        if (!c.connected) return // it said so itself
        log("nothing comes any more")
        c.graceJob?.cancel()
        c.connected = false
        c.ice = "failed"
        c.connection = "failed"
        sync(c)
        audioLost(c)
    }

    /** By itself, before the computer asked for a new one. The connection never called itself anything but connected. */
    private fun audioBack(c: Call) {
        c.ice = "connected"
        c.connection = "connected"
        c.connected = true
        if (_state.value.reconnecting) soundIsBack(c)
        sync(c)
    }

    private fun armGrace(c: Call, ms: Long) {
        c.graceJob?.cancel()
        c.graceJob = c.scope.launch {
            delay(ms)
            if (c.connected) return@launch
            c.ice = "failed"
            c.connection = "failed"
            sync(c)
            audioLost(c)
        }
    }

    /** The computer is told (sync) and answers with `offer-wanted`; if it does not in time, that was all. */
    private fun audioLost(c: Call) {
        c.graceJob?.cancel()
        if (!c.ready.isCompleted) return finish(c, Problem.AUDIO_FAILED)
        repairing(c)
    }

    private fun repairing(c: Call) {
        if (!_state.value.reconnecting) {
            _state.update { it.copy(reconnecting = true) }
            feedback.cue(Cue.CONNECTING)
            log("audio lost")
        }
        c.repairJob?.cancel()
        c.repairJob = c.scope.launch { delay(REPAIR_MS); finish(c, Problem.AUDIO_FAILED) }
    }

    private fun offerWanted(c: Call, request: JsonElement) {
        if (c.wanted == request && c.offerJob?.isActive == true) return // told again after a lost link
        c.wanted = request
        c.offerJob?.cancel()
        if (c.ready.isCompleted) repairing(c)
        c.offerJob = c.scope.launch {
            try {
                val sdp = openPeer(c)
                c.request = request
                val epoch = c.epoch
                val answer = sendOffer(c, Wire.offer(c.conversation ?: return@launch, request, sdp))
                if (c.epoch != epoch || answer.isEmpty()) return@launch
                withTimeout(ANSWER_MS) { c.audio?.answer(answer) }
                c.reportable = true
                sync(c)
            } catch (e: Exception) {
                if (e is CancellationException && e !is TimeoutCancellationException) throw e
                if (call !== c) return@launch
                log("new offer failed: ${(e as? LinkException)?.code ?: e.javaClass.simpleName}")
                if ((e as? LinkException)?.code == "voiceGone") return@launch finish(c, Problem.ENDED_THERE)
                if ((e as? LinkException)?.code == "invalidData") return@launch // not wanted any more
                c.request = request
                c.reportable = true
                c.ice = "failed"
                c.connection = "failed"
                sync(c)
            }
        }
    }

    /** The same offer again after a lost link: the computer gives the same answer. The repair's own time ends it. */
    private suspend fun sendOffer(c: Call, params: JsonObject): String {
        while (true) {
            try {
                return mesh.call(c.node, "voice.offer", params, START_MS).obj()?.text("sdp").orEmpty()
            } catch (e: LinkException) {
                if (e.code !in UNANSWERED) throw e
            }
            delay(OFFER_RETRY_MS)
        }
    }

    // ---------- mute ----------

    private val silent: Boolean get() = _state.value.muted || held

    private fun setMuted(on: Boolean) {
        val c = call ?: return
        if (_state.value.muted == on) return
        muted(c, on)
    }

    private fun muted(c: Call, on: Boolean) {
        _state.update { it.copy(muted = on, deaf = it.deaf && !on) }
        if (on) { c.micJob?.cancel(); applySilence(c); feedback.cue(Cue.MUTED) } else invite(c, Cue.UNMUTED)
        sync(c)
    }

    private fun hold(on: Boolean) {
        val c = call ?: return
        if (held == on) return
        held = on
        _state.update { it.copy(held = on, deaf = it.deaf && !on) }
        c.focusJob?.cancel()
        c.audio?.setPlayback(!(c.ducked || on))
        if (on) { c.micJob?.cancel(); applySilence(c); feedback.cue(Cue.HELD) } else invite(c, Cue.LISTENING)
        sync(c)
        log(if (on) "held" else "held no more")
    }

    /** Before the first "speak" the microphone stays silent. */
    private fun applySilence(c: Call) { c.audio?.setMic(!silent && c.ready.isCompleted) }

    /**
     * Brings the computer up to date: always with what is true now, never with a queue of what was. One at a time, so
     * two quick taps cannot arrive the wrong way round.
     */
    private fun sync(c: Call) {
        val conversation = c.conversation ?: return
        if (c.syncJob?.isActive == true || c.linkDown) return
        c.syncJob = c.scope.launch {
            var failures = 0
            while (isActive && !c.linkDown) {
                val muted = silent
                val peer = "${c.request}|${c.ice}|${c.connection}|$muted|${c.unlocked}"
                try {
                    when {
                        c.mutedThere != muted -> {
                            mesh.call(c.node, "voice.mute", Wire.mute(conversation, muted))
                            c.mutedThere = muted
                        }
                        c.reportable && c.peerThere != peer -> {
                            val unlocked = c.unlocked
                            mesh.call(c.node, "voice.peer", Wire.peer(conversation, c.request, c.ice, c.connection, muted, unlocked))
                            c.peerThere = peer
                            if (unlocked) c.unlockTold = true
                        }
                        else -> return@launch
                    }
                    failures = 0
                } catch (e: LinkException) {
                    if (e.code == "voiceGone") return@launch finish(c, Problem.ENDED_THERE)
                    // The link was made anew before anybody saw it gone: the computer waits to be asked.
                    if (e.code == "closed" && !c.linkDown) resume(c)
                    if (++failures > SYNC_TRIES) return@launch
                    delay(SYNC_RETRY_MS)
                }
            }
        }
    }

    // ---------- events ----------

    private fun onEvent(event: LinkEvent) {
        if (event.name == "voice-watch") { event.data.obj()?.let { onWatchEvent(event.node, it) }; return }
        if (event.name != "voice") return
        val data = event.data.obj() ?: return
        val c = call
        when {
            c == null || c.node != event.node -> orphan(event.node, data)
            c.conversation == null -> if (c.early.size < MAX_EARLY) c.early += data
            c.conversation == data.text("conversation") -> take(c, data)
            else -> orphan(event.node, data)
        }
    }

    /** News of a conversation this phone does not hold: one it gave up before hearing its name. It is stopped. */
    private fun orphan(node: String, data: JsonObject) {
        val id = data.text("conversation")
        if (id.isEmpty() || id in ended) return
        remember(id)
        if (data.text("type") == "state" && data.text("state").let { it == "off" || it == "error" }) return
        log("stopping an orphan")
        stopThere(node, id)
    }

    /** In order, each once. A hole is filled with `voice.resume`. */
    private fun take(c: Call, data: JsonObject) {
        c.heardFrom = true
        val n = data.number("seq")
        if (n == null) { apply(c, data); return }
        val last = c.seq
        if (last != null && n <= last) return
        if (last == null) c.seq = n - 1
        c.waiting[n] = data
        drain(c)
        if (call === c && c.waiting.isNotEmpty()) resume(c)
    }

    private fun drain(c: Call) {
        while (call === c) {
            val next = c.waiting.firstEntry() ?: return
            val last = c.seq
            if (last != null && next.key <= last) { c.waiting.pollFirstEntry(); continue }
            if (last != null && next.key != last + 1) return
            c.waiting.pollFirstEntry()
            c.seq = next.key
            apply(c, next.value)
        }
    }

    private fun apply(c: Call, e: JsonObject) {
        when (e.text("type")) {
            "state" -> applyState(c, e)
            "offer-wanted" -> offerWanted(c, e["request"] ?: JsonNull)
            "mute" -> e.flag("on")?.let { mutedByComputer(c, it) }
            "duck" -> {
                c.ducked = e.flag("on") == true
                c.audio?.setPlayback(!(c.ducked || held))
            }
            "close" -> {
                // The connection ends here; what comes next is `state` off, or `offer-wanted`.
                drop(c)
                c.epoch++
                c.reportable = false
                c.connected = false
                c.graceJob?.cancel()
                if (c.ready.isCompleted) repairing(c)
            }
            "cue" -> applyCue(c, e.text("cue"))
        }
    }

    private fun mutedByComputer(c: Call, on: Boolean) {
        // While our own word is still on its way (or the sound is held), what comes back is about something older.
        if (held || c.mutedThere != silent || _state.value.muted == on) return
        c.mutedThere = on
        muted(c, on)
    }

    private fun applyState(c: Call, e: JsonObject) {
        e.flag("muted")?.let { if (c.ready.isCompleted) mutedByComputer(c, it) }
        when (e.text("state")) {
            "connecting" -> { if (c.ready.isCompleted && !_state.value.reconnecting) repairing(c) }
            "live" -> remoteIs(c, Phase.LIVE)
            "standby" -> remoteIs(c, Phase.STANDBY)
            "error" -> Wire.problemOfCode(e.text("errorCode")).let { finish(c, it, if (it == Problem.NO_KEY) "" else e.text("error"), saidThere = true) }
            "off" -> {
                val reason = e.text("reason").ifEmpty { e.text("errorCode") }
                val watching = e["watch"].obj()
                if (reason == "watch" && !watching?.text("id").isNullOrEmpty()) return finish(c, saidThere = true, watching = watching)
                val problem = Wire.problemOfReason(reason)
                finish(c, problem, if (problem == Problem.FAILED) e.text("error") else "", Wire.endReason(reason), saidThere = true)
            }
        }
    }

    private fun remoteIs(c: Call, phase: Phase) {
        val before = c.remote
        c.remote = phase
        if (!c.ready.isCompleted) return checkReady(c)
        // After a reconnect only the audio's own state ends "reconnecting"; a session that never lost it ends it here.
        if (c.connected && _state.value.reconnecting) {
            _state.update { it.copy(phase = phase) }
            return soundIsBack(c)
        }
        _state.update { it.copy(phase = phase) }
        if (phase == Phase.STANDBY && before == Phase.LIVE && !_state.value.muted) feedback.cue(Cue.STANDBY)
    }

    private fun applyCue(c: Call, cue: String) {
        when (cue) {
            "working" -> startWorking(c)
            "done" -> {
                val heard = c.ticked
                stopWorking(c)
                confirming(c, false)
                // Work too quick for a tick needs no end either: the answer is the end.
                if (heard) sound(c, Cue.DONE)
            }
            "failed" -> { stopWorking(c); confirming(c, false); sound(c, Cue.FAILED) }
            "confirm" -> { stopWorking(c); confirming(c, true); sound(c, Cue.CONFIRM) }
            "arrival" -> sound(c, Cue.ARRIVAL)
        }
    }

    private fun sound(c: Call, cue: Cue) = feedback.cue(cue, ducked = speaking(c))
    private fun speaking(c: Call) = (c.audio?.outputLevel() ?: 0f) > Levels.SPEAKING

    private fun confirming(c: Call, on: Boolean) {
        c.confirmJob?.cancel()
        _state.update { it.copy(confirming = on) }
        if (on) c.confirmJob = c.scope.launch { delay(CONFIRM_MS); _state.update { it.copy(confirming = false) } }
    }

    private fun startWorking(c: Call) {
        confirming(c, false)
        if (c.workJob?.isActive == true) return
        c.ticked = false
        _state.update { it.copy(working = true) }
        tick(c)
    }

    private fun tick(c: Call) {
        c.workJob?.cancel()
        c.workJob = c.scope.launch {
            delay(TICK_AFTER_MS)
            var quiet = 0L
            while (quiet < WORK_QUIET_MS) {
                if (!held) { c.ticked = true; sound(c, Cue.TICK) }
                c.heardFrom = false
                delay(TICK_EVERY_MS)
                quiet = if (c.heardFrom) 0 else quiet + TICK_EVERY_MS
            }
            // The word that it ended may be lost: no ticking for ever, but "speak, I wait". An end that comes late is told.
            log("no word of the work")
            _state.update { it.copy(working = false) }
            if (!held) sound(c, Cue.STANDBY)
        }
    }

    private fun stopWorking(c: Call) {
        c.workJob?.cancel()
        c.workJob = null
        c.ticked = false
        _state.update { it.copy(working = false) }
    }

    // ---------- the link ----------

    private fun onLink(node: String, online: Boolean) {
        val c = call
        if (online) for ((id, at) in unwatched.toMap()) if (at == node) unwatchThere(node, id)
        if (online && c == null) takeBack()
        watch?.let { if (it.node == node && c == null) { if (online) watchLinked(it) else watchUnlinked(it) } }
        // A stop without a name would hit a start that is under way: that start sends it first itself.
        if (online) for ((id, at) in unstopped.toMap()) if (at == node && (id.isNotEmpty() || c == null)) stopThere(node, id)
        if (c == null) return
        if (c.node != node || c.conversation == null) return
        // Online by another way is a new link too: the computer holds its events until it is asked to go on.
        if (online) resume(c) else linkDown(c)
    }

    private fun linkDown(c: Call) {
        if (c.linkDown) return
        c.linkDown = true
        c.syncJob?.cancel()
        c.resumeJob?.cancel()
        c.workJob?.cancel() // nobody would say when it ended; it goes on with the link (resumed)
        c.linkJob = c.scope.launch {
            // The mesh waits longer after each failed try, up to 30 s: too long for a conversation that is held for 45.
            launch {
                while (true) {
                    delay(REDIAL_MS)
                    if (mesh.nodes.value.none { it.id == c.node && it.online }) mesh.retryNow()
                }
            }
            delay(LINK_QUIET_MS)
            _state.update { it.copy(linkLost = true) }
            feedback.cue(Cue.LINK_LOST)
            log("link lost")
            delay(LINK_LIMIT_MS - LINK_QUIET_MS)
            finish(c, Problem.LINK_TIMEOUT)
        }
        mesh.retryNow()
    }

    private fun resume(c: Call) {
        if (c.resumeJob?.isActive == true) return
        c.resumeJob = c.scope.launch {
            var failures = 0
            while (true) {
                val conversation = c.conversation ?: return@launch
                val answer = try {
                    mesh.call(c.node, "voice.resume", Wire.resume(conversation, c.seq ?: 0), RESUME_MS).obj()
                } catch (e: LinkException) {
                    if (e.code == "voiceGone") return@launch finish(c, Problem.ENDED_THERE)
                    log("resume failed: ${e.code}")
                    // With the link up only a hole was to be filled: better to go on without it than to stand still.
                    if (!c.linkDown && ++failures > RESUME_TRIES) {
                        c.waiting.firstEntry()?.let { c.seq = it.key - 1 }
                        return@launch drain(c)
                    }
                    delay(RESUME_RETRY_MS)
                    continue
                }
                resumed(c, answer ?: JsonObject(emptyMap()))
                return@launch
            }
        }
    }

    private fun resumed(c: Call, answer: JsonObject) {
        c.linkJob?.cancel()
        c.linkDown = false
        c.mutedThere = null
        c.peerThere = null
        if (_state.value.linkLost) {
            _state.update { it.copy(linkLost = false) }
            if (!_state.value.reconnecting) invite(c, Cue.LISTENING) // else when the sound is back
            log("link is back")
        }
        val there = answer["state"].obj()
        val events = answer["events"].array()
        if (events != null) {
            for (e in events) { val o = e.obj() ?: continue; o.number("seq")?.let { c.waiting[it] = o } ?: apply(c, o) }
            // What the computer sent is all there is: a hole that is left will not be filled.
            while (call === c && c.waiting.isNotEmpty()) { drain(c); if (c.waiting.isNotEmpty()) c.seq = c.waiting.firstKey() - 1 }
        } else {
            // Too long away for the events: where things stand now.
            c.seq = there?.number("seq")
            if (there != null) applyState(c, there)
            if (call === c && there?.get("confirm").obj() != null) { confirming(c, true); feedback.cue(Cue.CONFIRM) }
            drain(c)
        }
        // An offer whose answer the link lost is still wanted there.
        if (call === c) there?.get("offerWanted").obj()?.get("request")?.let { offerWanted(c, it) }
        if (call !== c) return
        if (_state.value.working && c.workJob?.isActive != true) tick(c)
        sync(c)
    }

    // ---------- the end ----------

    /**
     * The only way out of a call. The microphone is silent before this returns; the connection, the audio mode and
     * the session at the computer follow, whatever happens to anyone waiting.
     */
    private fun finish(c: Call, problem: Problem? = null, detail: String = "", reason: EndReason? = null, saidThere: Boolean = false, watching: JsonObject? = null) {
        if (call !== c) return
        call = null
        held = false
        log("ended${problem?.let { ": $it" } ?: ""}")
        drop(c)
        c.epoch++
        c.conversation?.let { if (saidThere) remember(it) else stopThere(c.node, it) }
        // It never came to talking: the watch it was to go on from is still there, unless the user wanted an end.
        val kept = c.from?.takeIf { !c.ready.isCompleted && watching == null }
        if (problem == null && reason == null && kept != null && watch === kept) stopWatching()
        when {
            watching != null -> {
                c.from?.let(::letGo)
                val w = Watch(c.node, watching.text("id"))
                beOnWatch(w, watching)
                feedback.cue(Cue.WATCH)
            }
            kept != null && watch === kept -> {
                _state.value = VoiceState(Phase.WATCH, problem = problem, detail = detail)
                if (kept.news.isEmpty()) feedback.cue(Cue.FAILED) // else the news has its own sound
            }
            else -> {
                _state.value = if (problem == null) VoiceState(Phase.ENDING) else VoiceState(Phase.ERROR, problem = problem, detail = detail)
                feedback.cue(if (problem == null) Cue.ENDED else Cue.FAILED)
            }
        }
        val phrase = when {
            problem != null -> Phrase.Trouble(problem)
            reason != null && reason != EndReason.OTHER -> Phrase.Ended(reason)
            else -> null // the user ended it, here or by voice: the sound is enough
        }
        ending = scope.launch {
            // Not cut off by the change of the sound's way - unless someone waits to talk again.
            if (startAfterEnd == null) delay(CUE_OUT_MS)
            c.closing?.join()
            try { audio.release() } catch (e: Exception) { log("release failed: ${e.javaClass.simpleName}") }
            if (_state.value.phase == Phase.ENDING) _state.value = VoiceState()
            ending = null
            val again = startAfterEnd
            startAfterEnd = null
            when {
                again != null -> begin(again.takeover, again.woken)
                kept != null && kept.news.isNotEmpty() -> { if (problem == Problem.PHONE_CALL && watch === kept) wake(kept) else tell(kept, problem) }
                phrase != null -> speak(phrase)
            }
            // The computer may have taken the watch for this start, or not: it knows.
            if (kept != null && watch === kept && call == null) standBy(kept)
            // Broken off, perhaps before it told what it was woken for.
            if (kept == null && watching == null && c.from != null && (problem != null || saidThere) && call == null && watch == null) {
                givenAway = SavedWatch(c.node, c.from.id)
                takeBack()
            }
        }
        c.scope.cancel() // last: this may well be running inside it
    }

    /** A start refused before there was a call. */
    private fun fail(problem: Problem) {
        val w = watch
        _state.value = if (w == null) VoiceState(Phase.ERROR, problem = problem) else _state.value.let { if (it.watching) it.copy(problem = problem, detail = "") else VoiceState(Phase.WATCH, problem = problem) }
        if (w != null && w.news.isNotEmpty()) return tell(w, problem)
        feedback.cue(Cue.FAILED)
        speak(Phrase.Trouble(problem))
    }

    // ---------- on watch ----------

    private fun beOnWatch(w: Watch, there: JsonObject? = null) {
        watch = w
        store.watch = SavedWatch(w.node, w.id)
        _state.value = VoiceState(Phase.WATCH)
        there?.let(::described)
        log("on watch")
        standBy(w)
    }

    private fun standBy(w: Watch) = if (mesh.nodes.value.any { it.id == w.node && it.online }) watchLinked(w) else watchUnlinked(w)

    private fun takeBack() {
        val given = givenAway ?: return
        scope.launch {
            val there = try { mesh.call(given.node, "voice.watch", Wire.watch(given.id), ASK_MS).obj() }
            catch (e: LinkException) { if (e.code in UNANSWERED) return@launch else null } // with the next link
            if (givenAway !== given || call != null || watch != null) return@launch
            givenAway = null
            if (there?.flag("active") != true) return@launch
            val problem = _state.value.problem
            beOnWatch(Watch(given.node, given.id), there)
            _state.update { it.copy(problem = problem) }
        }
    }

    private fun described(there: JsonObject) = _state.update { s ->
        if (!s.watching) s else s.copy(awaited = there.number("awaited")?.toInt() ?: s.awaited, watchesAll = there.text("scope").let { if (it.isEmpty()) s.watchesAll else it == "all" })
    }

    private fun onWatchEvent(node: String, e: JsonObject) {
        val id = e.text("watch")
        val w = watch
        if (w == null || w.id != id || w.node != node) {
            if (id.isEmpty() || id in watchesOver) return
            // Of a watch nobody told this phone of: with a conversation on, the word of its end was missed.
            val c = call
            if (c == null) unwatchThere(node, id) else if (c.node == node && c.conversation != null) resume(c)
            return
        }
        awake.stay(NEWS_MS)
        val n = e.number("seq") ?: ((w.seq ?: 0) + 1)
        val last = w.seq
        if (last != null && n <= last) return
        w.seq = n
        when (e.text("type")) {
            "news" -> {
                w.mayWake = e.flag("wake") != false
                // After a start that failed the computer sends the same once more, under a new number.
                for (item in Wire.news(e["items"])) w.news.firstOrNull { it.seq < n && it.news == item }?.let { it.seq = n } ?: run { w.news += Untold(n, item) }
                log("news")
                wake(w)
            }
            "changed" -> described(e)
            "over" -> return watchOver(w, Wire.problemOfReason(e.text("reason")), quietly = e.text("reason") in OVER_BY_US)
        }
        if (last != null && n > last + 1) ask(w) // something in between was lost
    }

    /** One start for all the news there is; while one is under way the computer puts the rest into it. */
    private fun wake(w: Watch) {
        if (call != null || w.news.isEmpty() || w.waking?.isActive == true || w.telling?.isActive == true) return
        w.waking = w.scope.launch {
            if (audio.busy) log("somebody is talking on this phone")
            audio.untilFree()
            if (watch !== w || call != null || w.news.isEmpty()) return@launch
            awake.stay(WAKE_MS)
            if (w.mayWake) begin(takeover = false, woken = true) else tell(w)
        }
    }

    /** By the phone's own voice, free: what no conversation could tell. [why]: said after it. Then the computer hears that it was. */
    private fun tell(w: Watch, why: Problem? = null) {
        if (w.telling?.isActive == true) return
        val before = talking
        telling = scope.launch {
            before?.join()
            var reason = why
            while (w.news.isNotEmpty()) {
                audio.untilFree()
                if (call != null) return@launch // it tells it
                awake.stay(WAKE_MS)
                val items = w.news.toList()
                feedback.cue(Cue.ARRIVAL)
                delay(ARRIVAL_MS)
                val said = Notices.phrases(items.map { it.news }).map { feedback.say(it) }
                if (false in said && audio.busy) continue // the phone rang: again after it
                w.news.removeAll(items)
                w.told = maxOf(w.told, items.maxOf { it.seq })
                log("told here")
                reason?.let { feedback.say(Phrase.Trouble(it)) }
                reason = null
            }
        }
        w.telling = telling
        if (watch === w) ask(w) // waits for the last word, and brings the news of having told it
    }

    private fun watchLinked(w: Watch) {
        w.linkJob?.cancel()
        if (_state.value.watching && _state.value.linkLost) {
            _state.update { it.copy(linkLost = false) }
            feedback.cue(Cue.WATCH)
            log("link is back")
        }
        ask(w)
    }

    /** Awake until the link is back, but not for ever: later the network's return or the next [check] finds it. */
    private fun watchUnlinked(w: Watch) {
        w.linkJob?.cancel()
        awake.stay(WATCH_QUIET_MS + RELINK_MS)
        w.linkJob = w.scope.launch {
            val redial = launch { while (true) { delay(REDIAL_MS); mesh.retryNow() } }
            delay(WATCH_QUIET_MS)
            redial.cancel()
            _state.update { if (it.watching) it.copy(linkLost = true) else it }
            feedback.cue(Cue.LINK_LOST)
            log("link lost")
        }
        mesh.retryNow()
    }

    /** How the watch stands there: an event may have been lost with the old link, or the whole watch with the computer. */
    private fun ask(w: Watch) {
        if (w.asking?.isActive == true) { w.askAgain = true; return }
        w.asking = w.scope.launch {
            var failures = 0
            while (true) {
                w.telling?.join()
                if (watch !== w || call != null) return@launch
                w.askAgain = false
                try {
                    val told = w.told
                    // First what was told here, or it comes back as news.
                    if (told > w.toldThere) { mesh.call(w.node, "voice.watched", Wire.watched(w.id, told)); w.toldThere = told }
                    val there = mesh.call(w.node, "voice.watch", Wire.watch(w.id), ASK_MS).obj()
                    failures = 0
                    if (watch !== w || call != null) return@launch
                    if (there != null && w.told == told && w.telling?.isActive != true) standing(w, there)
                    if (!w.askAgain && w.told == w.toldThere) return@launch
                } catch (e: LinkException) {
                    log("asking after the watch failed: ${e.code}")
                    when (e.code) {
                        "offline" -> return@launch // asked with the next link
                        "voiceGone", "unknownMethod", "notAllowed", "invalidData" -> return@launch watchOver(w, null)
                    }
                    if (++failures > ASK_TRIES) return@launch // the next check asks
                    delay(ASK_RETRY_MS)
                }
            }
        }
    }

    private fun standing(w: Watch, there: JsonObject) {
        if (there.flag("active") == false) return watchOver(w, null)
        val n = there.number("seq") ?: w.seq ?: 0
        if (n < (w.seq ?: 0)) return // older than what came meanwhile
        w.seq = n
        described(there)
        there.flag("wake")?.let { w.mayWake = it }
        w.news.clear()
        Wire.news(there["news"]).forEach { w.news += Untold(n, it) }
        wake(w)
    }

    /** Ended there. What it had to tell is still told. */
    private fun watchOver(w: Watch, problem: Problem?, quietly: Boolean = false) {
        if (watch !== w) return
        letGo(w)
        if (call != null) return // the conversation has the word
        log("the watch is over")
        _state.value = if (problem == null) VoiceState() else VoiceState(Phase.ERROR, problem = problem)
        if (w.news.isNotEmpty()) tell(w)
        if (quietly) return
        val telling = w.telling
        talking = scope.launch {
            telling?.join()
            if (call != null) return@launch
            feedback.cue(if (problem == null) Cue.ENDED else Cue.FAILED)
            feedback.say(if (problem == null) Phrase.Ended(EndReason.WATCH_OVER) else Phrase.Trouble(problem))
        }
    }

    /** By the user, or for another watch or computer. */
    private fun stopWatching() {
        val w = watch ?: return
        w.news.clear()
        letGo(w)
        unwatchThere(w.node, w.id)
    }

    /** No more this phone's watch: over, or in a conversation. */
    private fun letGo(w: Watch) {
        watchesOver += w.id
        while (watchesOver.size > MAX_ENDED) watchesOver.removeFirst()
        if (watch === w) { watch = null; store.watch = null }
        w.scope.cancel()
    }

    private fun unwatchThere(node: String, id: String) {
        if (id !in watchesOver) watchesOver += id
        unwatched[id] = node
        scope.launch {
            try {
                mesh.call(node, "voice.unwatch", Wire.watch(id), STOP_MS)
                unwatched -= id
            } catch (e: LinkException) {
                // Without a link, or an answer: once more with the next one.
                if (e.code !in UNANSWERED) unwatched -= id
            }
        }
    }

    private fun speak(phrase: Phrase) {
        hush()
        talking = scope.launch { feedback.say(phrase) }
    }

    private fun hush() {
        if (talking?.isActive == true || telling?.isActive == true) feedback.hush()
        talking?.cancel()
        talking = null
        telling?.cancel() // what it did not get to say is still news
    }

    private fun stopThere(node: String, conversation: String) {
        remember(conversation)
        unstopped[conversation] = node
        if (stopping[conversation]?.isActive == true) return
        stopping[conversation] = scope.launch {
            for (attempt in 1..STOP_TRIES) {
                try {
                    mesh.call(node, "voice.stop", Wire.stop(conversation), STOP_MS)
                    unstopped -= conversation
                    break
                } catch (e: LinkException) {
                    if (e.code == "voiceGone") { unstopped -= conversation; break }
                    // No link: onLink sends it when there is one. (The computer ends it by itself after 45 s.)
                    if (e.code == "offline" || e.code == "closed") break
                    delay(STOP_RETRY_MS)
                }
            }
            stopping -= conversation
        }
    }

    private fun remember(conversation: String) {
        if (conversation.isEmpty()) return
        ended += conversation
        while (ended.size > MAX_ENDED) ended.removeFirst()
    }

    private fun post(block: suspend () -> Unit) { scope.launch { block() } }

    companion object {
        val BAD = setOf("disconnected", "failed", "closed")
        /** Codes that say nothing of what became of a call. */
        private val UNANSWERED = setOf("timeout", "closed", "offline")

        const val OFFER_MS = 10_000L
        const val LOCK_LOOK_MS = 1_000L
        const val ONLINE_MS = 15_000L
        const val START_MS = 30_000L
        const val ANSWER_MS = 10_000L
        const val READY_MS = 20_000L
        const val DISCONNECTED_GRACE_MS = 1_500L // it says so only after 3 s without an answer (WebRtc)
        const val NETWORK_GRACE_MS = 4_000L
        const val SHAKY_MS = 30_000L
        const val FOCUS_LIMIT_MS = 60_000L
        /** The length of the two sounds that invite to speak. */
        const val CUE_GUARD_MS = 150L
        const val REPAIR_MS = 45_000L
        const val WAIT_TICK_MS = 2_500L
        const val LINK_QUIET_MS = 2_000L
        const val LINK_LIMIT_MS = 45_000L
        const val REDIAL_MS = 5_000L // more than a try needs through a relay on a slow network
        const val OFFER_RETRY_MS = 1_000L
        const val RESUME_MS = 8_000L
        const val RESUME_RETRY_MS = 1_000L
        const val TICK_AFTER_MS = 1_200L
        const val TICK_EVERY_MS = 1_800L
        const val WORK_QUIET_MS = 60_000L
        const val CONFIRM_MS = 60_000L
        /** On watch: how long the processor stays on for what has to be done then. */
        const val NEWS_MS = 10_000L
        const val WAKE_MS = 60_000L
        const val CHECK_MS = 20_000L
        const val RELINK_MS = 30_000L
        /** After so long without a link the user is told; until then it is looked for all the time. */
        const val WATCH_QUIET_MS = 60_000L
        const val ARRIVAL_MS = 650L
        private const val ASK_MS = 8_000L
        private const val ASK_TRIES = 3
        private const val ASK_RETRY_MS = 1_000L
        /** Reasons for the end of a watch that are this phone's own doing. */
        private val OVER_BY_US = setOf("unwatched", "unwatch", "stopped", "replaced", "started", "start", "taken")
        private const val CUE_OUT_MS = 450L
        const val STOP_MS = 8_000L
        const val STOP_FIRST_MS = 3_000L
        private const val RESUME_TRIES = 3
        private const val STOP_TRIES = 3
        private const val STOP_RETRY_MS = 1_000L
        private const val SYNC_TRIES = 3
        private const val SYNC_RETRY_MS = 1_000L
        private const val MAX_EARLY = 200
        private const val MAX_ENDED = 32
    }
}
