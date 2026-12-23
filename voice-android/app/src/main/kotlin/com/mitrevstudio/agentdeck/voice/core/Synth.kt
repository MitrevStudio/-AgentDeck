package com.mitrevstudio.agentdeck.voice.core

import kotlin.math.PI
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * The earcons, computed: no recording, so no licence. Three families that the ear tells apart without counting notes:
 * rising is "open" (connecting, listening, unmuted), falling is "closed" (muted, standby, ended), wooden and low is
 * "something is wrong" (failed, link lost). A question (confirm) repeats and stays up; an arrival is a bell.
 */
object Synth {
    const val RATE = 24_000
    private const val MASTER = .5f

    private enum class Tone(val attackMs: Int, val tail: Float, val decay: Float, val second: Float, val ratio: Float) {
        SOFT(12, .72f, .25f, .06f, 2f),
        GLASS(5, .95f, .55f, .22f, 2.015f),
        WOOD(3, .9f, .65f, .2f, 3f),
    }

    private class Note(val at: Int, val ms: Int, val from: Float, val to: Float, val gain: Float, val tone: Tone)

    private fun score(cue: Cue): List<Note> = when (cue) {
        Cue.CONNECTING -> listOf(Note(0, 110, 440f, 466f, .5f, Tone.SOFT), Note(90, 150, 587f, 622f, .5f, Tone.SOFT))
        Cue.LISTENING -> listOf(Note(0, 60, 784f, 784f, .5f, Tone.SOFT), Note(45, 95, 1175f, 1175f, .5f, Tone.GLASS))
        Cue.TICK -> listOf(Note(0, 55, 620f, 560f, .2f, Tone.SOFT))
        Cue.DONE -> listOf(Note(0, 90, 659f, 659f, .4f, Tone.GLASS), Note(80, 90, 784f, 784f, .4f, Tone.GLASS), Note(160, 200, 1047f, 1047f, .42f, Tone.GLASS))
        Cue.FAILED -> listOf(Note(0, 150, 330f, 311f, .7f, Tone.WOOD), Note(170, 240, 247f, 220f, .7f, Tone.WOOD))
        Cue.CONFIRM -> listOf(Note(0, 110, 698f, 880f, .5f, Tone.SOFT), Note(200, 110, 698f, 880f, .5f, Tone.SOFT), Note(400, 160, 698f, 932f, .5f, Tone.SOFT))
        Cue.ARRIVAL -> listOf(Note(0, 420, 1319f, 1319f, .32f, Tone.GLASS), Note(130, 460, 988f, 988f, .32f, Tone.GLASS))
        Cue.MUTED -> listOf(Note(0, 80, 587f, 587f, .5f, Tone.SOFT), Note(75, 140, 392f, 370f, .5f, Tone.SOFT))
        Cue.UNMUTED -> listOf(Note(0, 60, 392f, 392f, .5f, Tone.SOFT), Note(45, 95, 587f, 622f, .5f, Tone.SOFT))
        Cue.STANDBY -> listOf(Note(0, 320, 523f, 392f, .3f, Tone.SOFT))
        Cue.HELD -> listOf(Note(0, 90, 523f, 523f, .5f, Tone.WOOD), Note(140, 260, 523f, 392f, .5f, Tone.SOFT))
        Cue.LINK_LOST -> listOf(Note(0, 100, 440f, 440f, .6f, Tone.WOOD), Note(150, 100, 440f, 440f, .6f, Tone.WOOD), Note(300, 220, 294f, 277f, .6f, Tone.WOOD))
        // Rocks down and back: neither open nor closed. And the bell of an arrival, twice and climbing: it has to be noticed.
        Cue.WATCH -> listOf(Note(0, 200, 494f, 494f, .4f, Tone.SOFT), Note(190, 200, 370f, 370f, .4f, Tone.SOFT), Note(380, 310, 494f, 494f, .34f, Tone.SOFT))
        Cue.WAKE -> listOf(
            Note(0, 200, 988f, 988f, .5f, Tone.GLASS), Note(130, 240, 1319f, 1319f, .5f, Tone.GLASS),
            Note(330, 200, 988f, 988f, .5f, Tone.GLASS), Note(450, 250, 1568f, 1568f, .5f, Tone.GLASS),
        )
        Cue.ENDED -> listOf(Note(0, 130, 659f, 659f, .45f, Tone.GLASS), Note(110, 140, 523f, 523f, .45f, Tone.GLASS), Note(230, 280, 392f, 392f, .42f, Tone.SOFT))
    }

    /** How long it sounds. */
    fun lengthMs(cue: Cue): Long = score(cue).maxOf { it.at + it.ms }.toLong()

    fun render(cue: Cue): ShortArray {
        val notes = score(cue)
        val mix = FloatArray(notes.maxOf { it.at + it.ms } * (RATE / 1000))
        for (n in notes) {
            val start = n.at * (RATE / 1000)
            val count = n.ms * (RATE / 1000)
            val attack = n.tone.attackMs * (RATE / 1000)
            val tail = count * n.tone.tail
            var phase = 0.0
            for (i in 0 until count) {
                val t = i.toFloat() / count
                val hz = n.from + (n.to - n.from) * ease(t)
                val overtone = n.tone.second * (1 - t) * (1 - t)
                val s = (1 - n.tone.second) * sin(2 * PI * phase) + overtone * sin(2 * PI * phase * n.tone.ratio)
                val envelope = ease(i.toFloat() / attack) * ease((count - 1 - i) / tail) * (1 - n.tone.decay * t)
                mix[start + i] += (s * envelope * n.gain).toFloat()
                phase += hz / RATE
            }
        }
        return ShortArray(mix.size) { (mix[it] * MASTER * 32767).roundToInt().coerceIn(-32768, 32767).toShort() }
    }

    private fun ease(x: Float): Float { val t = x.coerceIn(0f, 1f); return t * t * (3 - 2 * t) }
}
