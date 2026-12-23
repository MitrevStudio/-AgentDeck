package com.mitrevstudio.agentdeck.voice.core

enum class Phase {
    IDLE, CONNECTING, LIVE, STANDBY, ENDING, ERROR,
    /** No conversation and nothing paid: the computer wakes this phone when a session has an answer (docs/DESIGN.md 6). */
    WATCH,
}

/** What the screen and the notification show: one word for the whole situation. */
enum class Face { IDLE, CONNECTING, LISTENING, STANDBY, MUTED, HELD, DEAF, LINK_LOST, RECONNECTING, ENDING, ERROR, WATCH }

data class VoiceState(
    val phase: Phase = Phase.IDLE,
    val muted: Boolean = false,
    /** Another app has the sound (a phone call): the conversation waits, silent both ways. */
    val held: Boolean = false,
    /** The microphone is open and gives nothing: nobody is heard, whatever the screen would like to say. */
    val deaf: Boolean = false,
    /** The control link is down. The audio does not use it and may well go on. */
    val linkLost: Boolean = false,
    /** The audio connection is being made anew. */
    val reconnecting: Boolean = false,
    val working: Boolean = false,
    val confirming: Boolean = false,
    val problem: Problem? = null,
    /** The computer's own words about [problem], in its language: for the screen, never aloud. */
    val detail: String = "",
    /** On watch: how many sessions still work, and whether every session wakes it or only the ones given work here. */
    val awaited: Int = 0,
    val watchesAll: Boolean = false,
) {
    val active: Boolean get() = phase == Phase.CONNECTING || phase == Phase.LIVE || phase == Phase.STANDBY

    val watching: Boolean get() = phase == Phase.WATCH

    /** For headsets: "playing" while the user is heard, so that their one button sends what turns it round. */
    val playing: Boolean get() = active && !muted && !held

    /** The next tap takes the conversation over from wherever it is on. */
    val canTakeOver: Boolean get() = (phase == Phase.ERROR || watching) && problem == Problem.BUSY

    val face: Face
        get() = when (phase) {
            Phase.IDLE -> Face.IDLE
            Phase.ENDING -> Face.ENDING
            Phase.ERROR -> Face.ERROR
            Phase.WATCH -> Face.WATCH
            else -> when {
                held -> Face.HELD
                muted -> Face.MUTED
                deaf -> Face.DEAF
                linkLost -> Face.LINK_LOST
                reconnecting -> Face.RECONNECTING
                phase == Phase.CONNECTING -> Face.CONNECTING
                phase == Phase.STANDBY -> Face.STANDBY
                else -> Face.LISTENING
            }
        }
}
