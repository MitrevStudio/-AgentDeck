package com.mitrevstudio.agentdeck.voice.core

/** What the app's screen being opened means. Only what is on the list can start or unmute anything. */
enum class Arrival {
    /** Nothing was asked for. */
    LOOK,
    /** The app was opened: starts a conversation if the user set it so, but never touches one that is on. */
    OPENED,
    /** A press on "tap to talk" while nothing was on: as [OPENED], whatever the setting. */
    START,
    /** The user asked to talk, by a button of this app: also opens a microphone that is off. */
    TALK;

    companion object {
        const val TALK_ACTION = "com.mitrevstudio.agentdeck.voice.OPEN_AND_TALK"
        const val START_ACTION = "com.mitrevstudio.agentdeck.voice.OPEN_AND_START"
        private val TALKS = setOf(
            TALK_ACTION, "android.intent.action.ASSIST", "android.intent.action.VOICE_COMMAND", "android.speech.action.VOICE_SEARCH_HANDS_FREE",
        )

        fun of(action: String?, launcher: Boolean, fromHistory: Boolean, own: Boolean): Arrival = when {
            fromHistory -> LOOK
            // Any app can send these: what is not certainly our own may start, and never opens a microphone that is off.
            action in TALKS -> if (own) TALK else START
            action == START_ACTION -> START
            action == "android.intent.action.MAIN" && launcher -> OPENED
            else -> LOOK // the notification's body, and whatever another app may send
        }
    }
}

/** How a press on the screen ended. */
enum class Press {
    NOTHING, TAP, HOLD;

    companion object {
        /** [cancelled]: the system took the finger for a gesture of its own (home, back). */
        fun of(long: Boolean, cancelled: Boolean): Press = if (cancelled) NOTHING else if (long) HOLD else TAP

        /** Whether a finger that came down here may be about to make such a gesture. */
        fun atEdge(x: Float, y: Float, width: Int, height: Int, left: Int, top: Int, right: Int, bottom: Int): Boolean =
            x < left || y < top || x >= width - right || y >= height - bottom
    }
}
