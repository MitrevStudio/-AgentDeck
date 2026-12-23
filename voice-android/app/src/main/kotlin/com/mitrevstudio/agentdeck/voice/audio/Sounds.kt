package com.mitrevstudio.agentdeck.voice.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.SystemClock
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import com.mitrevstudio.agentdeck.voice.core.Cue
import com.mitrevstudio.agentdeck.voice.core.Feedback
import com.mitrevstudio.agentdeck.voice.core.Phrase
import com.mitrevstudio.agentdeck.voice.core.Synth
import kotlinx.coroutines.flow.StateFlow
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Earcons, their haptic counterparts, and the local voice. */
class Sounds(
    context: Context,
    private val voice: LocalVoice,
    private val inCall: () -> Boolean,
    private val volume: () -> Float,
    private val haptics: () -> Boolean,
) : Feedback {
    private val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "voice-cues") }
    private val rendered = ConcurrentHashMap<Cue, ShortArray>()
    private val vibrator: Vibrator? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        else context.getSystemService(Vibrator::class.java)

    // Beside the player, in the order of need: the first sound of a cold start does not wait for the others.
    init { thread(name = "voice-synth") { Cue.entries.forEach(::pcm) } }

    private fun pcm(cue: Cue) = rendered.getOrPut(cue) { Synth.render(cue) }

    override fun cue(cue: Cue, ducked: Boolean) {
        val asked = SystemClock.elapsedRealtime()
        if (haptics()) vibrate(cue)
        val gain = volume() * if (ducked) DUCKED else 1f
        if (gain > 0f) executor.execute { play(cue, gain, asked) }
    }

    /** A track for each cue: it is written whole, plays by itself and is let go after its end. */
    private fun play(cue: Cue, gain: Float, asked: Long) {
        val sound = pcm(cue)
        var track: AudioTrack? = null
        try {
            // During a call the media path of a headset is closed and its voice path open; outside it is the reverse.
            val usage = if (inCall()) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_ASSISTANT
            track = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                .setAudioFormat(
                    AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setSampleRate(Synth.RATE).build(),
                )
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(sound.size * 2)
                .build()
            track.write(sound, 0, sound.size, AudioTrack.WRITE_BLOCKING)
            track.setVolume(gain)
            track.play()
            if (cue != Cue.TICK) Log.i(TAG, "cue $cue after ${SystemClock.elapsedRealtime() - asked} ms")
            executor.schedule({ track.release() }, sound.size * 1000L / Synth.RATE + 300, TimeUnit.MILLISECONDS)
        } catch (e: RuntimeException) { // the output went away: a missed sound must not end anything
            Log.w(TAG, "cue $cue not played: ${e.javaClass.simpleName}")
            track?.release()
        }
    }

    private fun vibrate(cue: Cue) {
        val v = vibrator?.takeIf { it.hasVibrator() } ?: return
        // Pauses and pulses in turn, in milliseconds: the same families as the sounds.
        val pattern = when (cue) {
            Cue.TICK, Cue.DONE, Cue.STANDBY -> return
            Cue.CONNECTING -> longArrayOf(0, 25)
            Cue.LISTENING -> longArrayOf(0, 25, 70, 45)
            Cue.UNMUTED -> longArrayOf(0, 25, 60, 25)
            Cue.MUTED -> longArrayOf(0, 90)
            Cue.ARRIVAL -> longArrayOf(0, 35)
            Cue.CONFIRM -> longArrayOf(0, 40, 80, 40, 80, 40)
            Cue.FAILED -> longArrayOf(0, 160, 90, 160)
            Cue.HELD -> longArrayOf(0, 200, 90, 40)
            Cue.LINK_LOST -> longArrayOf(0, 60, 70, 60, 70, 180)
            Cue.ENDED -> longArrayOf(0, 60, 80, 160)
            Cue.WATCH -> longArrayOf(0, 30, 130, 30, 130, 30)
            Cue.WAKE -> longArrayOf(0, 120, 80, 120, 200, 120, 80, 300)
        }
        val effect = VibrationEffect.createWaveform(pattern, -1)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                v.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_COMMUNICATION_REQUEST))
            } else {
                @Suppress("DEPRECATION")
                v.vibrate(effect, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_REQUEST).build())
            }
        }
    }

    /** What cannot be said (somebody is on the phone) is at least felt, whatever the setting: there is no other sign. */
    override suspend fun say(phrase: Phrase): Boolean = voice.say(phrase).also { if (!it) vibrate(Cue.FAILED) }
    val speaking: StateFlow<Boolean> get() = voice.speaking
    override fun hush() = voice.hush()

    private companion object {
        const val TAG = "VoiceCues"
        const val DUCKED = .25f
    }
}
