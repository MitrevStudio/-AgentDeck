package com.mitrevstudio.agentdeck.voice.core

/**
 * Tells a dead way of the sound from a weak one, sooner than WebRTC, which first says so after 5 s and more. Fed with
 * the connection's own counters four times a second: [sample]'s `life` is everything that ever came from the other side (its
 * sound, its answers to our checks), `asked` the checks we sent. Dead is [LIMIT_MS] without any of it, during which at
 * least [CHECKS] checks went out: a check or two are lost on any weak network, and a pause of our own is nobody's silence.
 */
class PathWatch {
    private var life = -1L
    private var askedThen = 0L
    private var quietMs = 0L
    private var at = 0L
    private var silent = false

    /** → what it is now if that has changed (true: nothing comes), else null. */
    fun sample(now: Long, life: Long, asked: Long): Boolean? {
        val step = minOf(now - at, MAX_STEP_MS)
        at = now
        if (life != this.life) {
            this.life = life
            askedThen = asked
            quietMs = 0
            return if (silent) { silent = false; false } else null
        }
        quietMs += step
        if (silent || quietMs < LIMIT_MS || asked - askedThen < CHECKS) return null
        silent = true
        return true
    }

    companion object {
        const val EVERY_MS = 250L
        const val LIMIT_MS = 2_250L
        const val CHECKS = 4
        /** After a stall of the app: at most this counts. */
        private const val MAX_STEP_MS = 1_000L
    }
}
