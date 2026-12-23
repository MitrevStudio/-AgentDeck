package com.mitrevstudio.agentdeck.voice.core

/** What the conversation needs from the phone. The controller sees only these, so it is tested without Android. */

/** Where the voice comes out; [wire] is its name in `voice.start`. */
enum class Output(val wire: String) { SPEAKER("speaker"), EARPIECE("earpiece"), WIRED("wired"), BLUETOOTH("bluetooth") }

/** One peer connection. Used once: a reconnect makes a new one after [close] of the old. */
interface AudioCall {
    /**
     * Makes the complete SDP offer. Opens the microphone (silent at the source when [micOn] is false), but only after
     * [free] returned: what does not need it is done while its last user still lets go.
     */
    suspend fun offer(micOn: Boolean, free: suspend () -> Unit = {}): String
    suspend fun answer(sdp: String)
    fun setMic(on: Boolean)
    fun setPlayback(on: Boolean)
    /** RMS 0..1 of what is heard now and of what the microphone picks up. */
    fun outputLevel(): Float
    fun inputLevel(): Float
    /** Returns when the microphone and the connection are really gone. Safe to call twice and during [offer]. */
    suspend fun close()
}

enum class AudioFault { MICROPHONE, PLAYBACK }

/** Called on any thread. The states carry the names of the web API ("checking", "connected", "failed"...). */
interface AudioCallListener {
    fun onState(ice: String, connection: String)
    fun onFault(fault: AudioFault)
    /** The open microphone gives nothing at all (another app has it, or the phone's own switch is off), or does again. */
    fun onDeaf(deaf: Boolean)
    /** Nothing at all comes from the other side any more, whatever the states still say; or something does again. */
    fun onSilence(silent: Boolean)
}

fun interface AudioCallFactory { fun create(listener: AudioCallListener): AudioCall }

/** The phone's audio as a whole: focus, call mode and routing. */
interface AudioSession {
    /** False: something with a better claim to the sound has it (a phone call). */
    suspend fun acquire(): Boolean
    suspend fun release()
    /** After the focus was lost for good: asks for it again. */
    fun regain(): Boolean
    val output: Output
    /** The voice will go to a Bluetooth headset: its voice link takes a second or two to open, and cuts what plays then. */
    val bluetooth: Boolean
    /** Returns when the device asked for has the sound, or did not take it for a while. */
    suspend fun settled()
    /** Somebody else is talking on this phone: a phone call, or a call of another app. */
    val busy: Boolean
    /** Returns when nobody is [busy] (any more). */
    suspend fun untilFree()
}

/** Keeps the phone's processor running for a while from now on. Between such moments it may sleep. */
fun interface Awake { fun stay(ms: Long) }

/** The watch this phone is on, kept over a restart of the app: its news is still told then. */
interface WatchStore { var watch: SavedWatch? }
data class SavedWatch(val node: String, val id: String)

interface Feedback {
    fun cue(cue: Cue, ducked: Boolean = false)
    /** Local text to speech, for when there is no session to speak with. Returns when it was said; false: it could not be. */
    suspend fun say(phrase: Phrase): Boolean
    /** Everything the phone's own voice says or is about to say. */
    fun hush()
}

interface Conditions {
    /** The computer to talk to, or null when nothing is paired. */
    val home: String?
    val microphoneAllowed: Boolean
    val networkUp: Boolean
    /** The phone is locked and the user does not want conversations started on it then. */
    val lockedOut: Boolean
    /** The phone is locked now: the computer then does nothing critical, and types in no terminal. */
    val locked: Boolean
    /** There is a pairing, but the phone's store of keys does not open. */
    val keysUnreadable: Boolean
    /** "bg" or "en". */
    val locale: String
    /** Android gives this app the microphone now, also with the screen off. Not after it brought the app back by itself. */
    val mayListen: Boolean
    /** After how many seconds of silence a conversation becomes a watch; null: never. */
    val watchAfterS: Int?
    /** The assistant opens with what happened since the last conversation. */
    val brief: Boolean
}

enum class Cue { CONNECTING, LISTENING, TICK, DONE, FAILED, CONFIRM, ARRIVAL, MUTED, UNMUTED, STANDBY, HELD, LINK_LOST, ENDED, WATCH, WAKE }

enum class Problem {
    NOT_PAIRED, NO_MICROPHONE_PERMISSION, MICROPHONE_FAILED, NO_NETWORK, COMPUTER_OFFLINE, OUTDATED, APP_OUTDATED, WRONG_COMPUTER, NO_RELAY, NOT_ALLOWED, UNAVAILABLE, NO_KEY,
    BUSY, PHONE_CALL, OPEN_THE_APP, LOCKED, KEYS_UNREADABLE, SOUND_TAKEN, MICROPHONE_SILENT, AUDIO_FAILED, LINK_TIMEOUT, ENDED_THERE, UNPAIRED, FAILED,
}

enum class EndReason { IDLE, TIME_CAP, SLEEP, MOVED, FROM_COMPUTER, QUIT, WATCH_OVER, OTHER }

sealed interface Phrase {
    data class Trouble(val problem: Problem) : Phrase
    data class Ended(val reason: EndReason) : Phrase
    data class Finished(val title: String) : Phrase
    data class Waiting(val title: String) : Phrase
    data class Several(val finished: Int, val waiting: Int) : Phrase
    data class Paired(val name: String) : Phrase
}
