package com.mitrevstudio.agentdeck.voice.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

/**
 * The loudness of one side of the conversation. One writer (a WebRTC audio thread, every 10 ms), any readers. The
 * sound itself is read in place and never kept.
 */
class Levels(private val clock: () -> Long) {
    @Volatile private var envelope = 0f
    @Volatile private var sampledAt = Long.MIN_VALUE / 2

    /** 16-bit PCM in native order. Leaves the buffer's position and byte order as they were. */
    fun accept(data: ByteBuffer, samples: Int) {
        if (samples <= 0 || samples > data.remaining() / 2) return
        val order = data.order()
        data.order(ByteOrder.nativeOrder())
        val start = data.position()
        // At most 64 samples of a block: enough for a meter, and this is the audio thread.
        val step = maxOf(1, samples / MAX_READS)
        var sum = 0L
        var count = 0
        var i = 0
        while (i < samples) {
            val s = data.getShort(start + i * 2).toInt()
            sum += s * s
            count++
            i += step
        }
        data.order(order)
        accept(sqrt(sum.toFloat() / count) / 32768f)
    }

    private fun accept(rms: Float) {
        val now = clock()
        val old = if (now - sampledAt > STALE_MS) 0f else envelope
        envelope = old + (rms - old) * if (rms > old) .78f else .18f // up at once, down gently
        sampledAt = now
    }

    /** RMS 0..1; silence when nothing came for a while. */
    fun now(): Float = if (clock() - sampledAt <= STALE_MS) envelope else 0f

    companion object {
        private const val STALE_MS = 180L
        private const val MAX_READS = 64
        /** Above this somebody speaks. */
        const val SPEAKING = .01f

        /** For the eye: quiet syllables show, loud ones do not peg it. */
        fun visible(rms: Float): Float = if (rms <= SPEAKING) 0f else sqrt((rms - SPEAKING) * 5f).coerceIn(.08f, 1f)
    }
}
