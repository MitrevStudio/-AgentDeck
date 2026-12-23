package com.mitrevstudio.agentdeck.voice.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.mitrevstudio.agentdeck.voice.core.Phrase
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * The phone's own voice, for what must be said when there is no session: what went wrong, how it ended, a session's
 * news. In the app's language; a phone with no Bulgarian voice says it in English rather than not at all. The engine
 * is started ahead of need ([warm]): starting takes about a second.
 *
 * [texts] gives a phrase in a language ("bg", "en").
 */
class LocalVoice(context: Context, private val language: () -> String, private val inCall: () -> Boolean, private val texts: (Phrase, String) -> String) {
    private val context = context.applicationContext
    private val manager = context.getSystemService(AudioManager::class.java)
    private var tts: TextToSpeech? = null
    private var ready: CompletableDeferred<Boolean>? = null
    private val said = ConcurrentHashMap<String, CompletableDeferred<Unit>>()
    private var count = 0
    /** Grows with every [hush]: what was asked for before it is not said any more. */
    @Volatile private var hushes = 0
    private val _speaking = MutableStateFlow(false)
    val speaking: StateFlow<Boolean> = _speaking.asStateFlow()

    private fun attributes(usage: Int) = AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attributes(AudioAttributes.USAGE_ASSISTANT)).setOnAudioFocusChangeListener {}.build()

    suspend fun warm() = withContext(Dispatchers.Main.immediate) { engine() }

    private suspend fun engine(): TextToSpeech? {
        val waiting = ready ?: CompletableDeferred<Boolean>().also { r ->
            ready = r
            tts = TextToSpeech(context) { status -> r.complete(status == TextToSpeech.SUCCESS) }.also { t ->
                t.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String) = Unit
                    override fun onDone(id: String) { said.remove(id)?.complete(Unit) }
                    override fun onStop(id: String, interrupted: Boolean) { said.remove(id)?.complete(Unit) }
                    @Deprecated("Deprecated in Java") override fun onError(id: String) { said.remove(id)?.complete(Unit) }
                    override fun onError(id: String, code: Int) { said.remove(id)?.complete(Unit) }
                })
            }
        }
        if (withTimeoutOrNull(START_MS) { waiting.await() } == true) return tts
        Log.w(TAG, "no text to speech on this phone")
        if (waiting.isCompleted) { tts?.shutdown(); tts = null; ready = null } // tried again the next time
        return null
    }

    /** → false: it could not be said, because of a phone call or for want of a voice. */
    suspend fun say(phrase: Phrase): Boolean {
        val asked = hushes
        return withContext(Dispatchers.Main.immediate) {
            _speaking.value = true
            try { speak(phrase, asked) } finally { _speaking.value = false }
        }
    }

    private suspend fun speak(phrase: Phrase, asked: Int): Boolean {
        val engine = engine() ?: return false
        if (hushes != asked) return true
        val wanted = language()
        val spoken = if (engine.setLanguage(Locale.forLanguageTag(wanted)) >= TextToSpeech.LANG_AVAILABLE) wanted else {
            engine.setLanguage(Locale.ENGLISH)
            "en"
        }
        // Another app that holds on to the sound is talked over; a person on the phone is not.
        if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED && manager.mode in PHONE) return false
        // During a conversation a headset hears only its voice path.
        engine.setAudioAttributes(attributes(if (inCall()) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_ASSISTANT))
        val id = "say-${++count}"
        val done = CompletableDeferred<Unit>()
        said[id] = done
        try {
            if (engine.speak(texts(phrase, spoken), TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) return false
            withTimeoutOrNull(SPEAK_MS) { done.await() }
            return true
        } finally {
            said -= id
            manager.abandonAudioFocusRequest(focus)
        }
    }

    fun hush() { hushes++; runCatching { tts?.stop() } }

    private companion object {
        const val TAG = "VoiceTts"
        val PHONE = setOf(AudioManager.MODE_IN_CALL, AudioManager.MODE_RINGTONE)
        const val START_MS = 6_000L
        const val SPEAK_MS = 30_000L
    }
}
