package com.mitrevstudio.agentdeck.voice.core

import java.nio.ByteBuffer

/**
 * Tells a microphone that gives nothing from a quiet room: Android hands exact zeros to an app that may not listen
 * (another app has the microphone, or the phone's own switch is off), while a room is never that silent.
 *
 * Some phones' noise suppression (Samsung's, for one) also gives exact zeros for as long as nobody speaks. So once
 * anything was heard, zeros alone say nothing, however long: only the system's own word counts ([asked] answers
 * whether it silenced us; asked once a second, as it is a call to another process). One writer, the audio thread;
 * [open] from any.
 */
class SilenceWatch(private val clock: () -> Long, private val asked: () -> Boolean, private val tell: (Boolean) -> Unit) {
    @Volatile private var since = NONE
    @Volatile private var deaf = false
    @Volatile private var heard = false
    private var askedAt = NONE
    @Volatile private var on = false

    /** The microphone is meant to be heard from now on, or not. */
    fun open(yes: Boolean) {
        if (on == yes) return
        on = yes
        since = NONE
        deaf = false
    }

    fun accept(data: ByteBuffer) {
        if (!on) return
        if (!allZero(data)) {
            heard = true
            since = NONE
            if (deaf) { deaf = false; tell(false) }
            return
        }
        val now = clock()
        if (since == NONE) since = now
        if (deaf || now - since < FIRST_MS) return
        if (heard) {
            if (askedAt != NONE && now - askedAt < ASK_EVERY_MS) return
            askedAt = now
            if (!asked()) return
        }
        deaf = true
        tell(true)
    }

    private fun allZero(data: ByteBuffer): Boolean {
        for (i in data.position() until data.limit()) if (data.get(i) != 0.toByte()) return false
        return true
    }

    companion object {
        const val FIRST_MS = 3_000L
        const val ASK_EVERY_MS = 1_000L
        private const val NONE = -1L
    }
}
