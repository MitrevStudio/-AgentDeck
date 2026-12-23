package com.mitrevstudio.agentdeck.voice.audio

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import com.mitrevstudio.agentdeck.voice.core.AudioDevice
import com.mitrevstudio.agentdeck.voice.core.AudioSession
import com.mitrevstudio.agentdeck.voice.core.DeviceKind
import com.mitrevstudio.agentdeck.voice.core.Output
import com.mitrevstudio.agentdeck.voice.core.RouteWatch
import com.mitrevstudio.agentdeck.voice.core.Routing
import kotlinx.coroutines.android.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

private const val TAG = "VoiceAudio"

/**
 * The phone's sound during a conversation: focus, the call mode (echo cancellation needs it, and Bluetooth headsets
 * give their microphone only in it) and the device. Follows headsets as they come and go. Android 12 has one call
 * for the device; before it, Bluetooth's voice link is opened by hand and answers by a broadcast.
 *
 * Runs on its own thread: these calls go to the system and some take long.
 */
class AudioRouter(context: Context, private val onFocus: (mine: Boolean, forGood: Boolean) -> Unit) : AudioSession {
    private val context = context.applicationContext
    private val manager = context.getSystemService(AudioManager::class.java)
    private val handler = Handler(HandlerThread("voice-audio").apply { start() }.looper)
    private val dispatcher = handler.asCoroutineDispatcher()

    @Volatile private var active = false
    private var modeBefore = AudioManager.MODE_NORMAL
    private var newest: Int? = null
    private val failed = HashSet<Int>()
    private var current: AudioDevice? = null
    private val watch = RouteWatch()
    /** Another app has the sound: its devices are not ours to choose. */
    private var away = false

    @Volatile override var output: Output = Output.SPEAKER
        private set

    /** Whether the sound is in the call mode now: earcons then go the way of the voice. */
    @Volatile var inCall = false
        private set

    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
        )
        .setOnAudioFocusChangeListener({ change ->
            when (change) {
                AudioManager.AUDIOFOCUS_GAIN -> { back(); onFocus(true, false) }
                AudioManager.AUDIOFOCUS_LOSS -> { away = true; onFocus(false, true) }
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> { away = true; onFocus(false, false) }
                else -> Unit // someone speaks over us for a moment: both can be heard
            }
        }, handler)
        .build()

    override suspend fun acquire(): Boolean = withContext(dispatcher) {
        if (manager.mode == AudioManager.MODE_IN_CALL || manager.mode == AudioManager.MODE_RINGTONE) return@withContext false
        if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return@withContext false
        active = true
        away = false
        newest = null
        failed.clear()
        current = null
        modeBefore = manager.mode
        enterCallMode()
        devices.first = true
        manager.registerAudioDeviceCallback(devices, handler)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) manager.addOnCommunicationDeviceChangedListener(context.mainExecutor, changed)
        else {
            ContextCompat.registerReceiver(
                context, sco, IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED), null, handler, ContextCompat.RECEIVER_EXPORTED,
            )
        }
        route()
        true
    }

    override suspend fun release() = withContext(dispatcher) {
        if (!active) return@withContext
        active = false
        handler.removeCallbacks(late)
        watch.choose(null)
        manager.unregisterAudioDeviceCallback(devices)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            manager.removeOnCommunicationDeviceChangedListener(changed)
            manager.clearCommunicationDevice()
        } else {
            runCatching { context.unregisterReceiver(sco) }
            legacy(null)
        }
        manager.mode = if (modeBefore == AudioManager.MODE_IN_COMMUNICATION) AudioManager.MODE_NORMAL else modeBefore
        inCall = false
        manager.abandonAudioFocusRequest(focus)
        Log.i(TAG, "released")
    }

    override fun regain(): Boolean {
        if (manager.mode == AudioManager.MODE_IN_CALL) return false
        if (manager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
        handler.post(::back)
        return true
    }

    override val bluetooth: Boolean
        get() = Routing.choose(known(available()))?.kind?.output == Output.BLUETOOTH

    override suspend fun settled() {
        withTimeoutOrNull(SETTLE_MS) { while (!withContext(dispatcher) { !active || away || watch.settled }) delay(40) }
    }

    /**
     * Other apps' calls set the mode as well, and some leave it so after them: those count only while they record or
     * play a voice.
     */
    override val busy: Boolean
        get() = when (manager.mode) {
            AudioManager.MODE_NORMAL -> false
            AudioManager.MODE_IN_COMMUNICATION -> !active && (
                manager.activeRecordingConfigurations.any { it.clientAudioSource == MediaRecorder.AudioSource.VOICE_COMMUNICATION } ||
                    manager.activePlaybackConfigurations.any { it.audioAttributes.usage == AudioAttributes.USAGE_VOICE_COMMUNICATION }
                )
            else -> true
        }

    override suspend fun untilFree() {
        while (busy) {
            while (busy) delay(BUSY_POLL_MS)
            delay(AFTER_CALL_MS) // the phone is taken from the ear, and its sound put back in order
        }
    }

    /** The sound is ours again, and whoever had it may have left the devices anyhow. */
    private fun back() {
        if (!active) return
        away = false
        current = null
        failed.clear()
        enterCallMode()
        route()
    }

    private fun enterCallMode() {
        manager.mode = AudioManager.MODE_IN_COMMUNICATION
        inCall = true
    }

    private val devices = object : AudioDeviceCallback() {
        var first = true
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
            // The first call lists what is there already: nothing of it is new.
            if (first) { first = false; return }
            // A headset is listed twice, its microphone under another id: only outputs can be chosen.
            val headset = added.firstOrNull { it.isSink && kind(it)?.output.let { o -> o == Output.BLUETOOTH || o == Output.WIRED } } ?: return
            newest = headset.id
            failed.clear()
            route()
        }
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = route()
    }

    private fun kind(d: AudioDeviceInfo): DeviceKind? = when (d.type) {
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> DeviceKind.BLUETOOTH_SCO
        AudioDeviceInfo.TYPE_BLE_HEADSET -> DeviceKind.BLE_HEADSET
        AudioDeviceInfo.TYPE_HEARING_AID -> DeviceKind.HEARING_AID
        AudioDeviceInfo.TYPE_USB_HEADSET -> DeviceKind.USB_HEADSET
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> DeviceKind.WIRED
        AudioDeviceInfo.TYPE_USB_DEVICE -> DeviceKind.USB_OUTPUT // headphones on a converter, for one
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> DeviceKind.SPEAKER
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> DeviceKind.EARPIECE
        else -> null
    }

    private fun available(): List<AudioDeviceInfo> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) manager.availableCommunicationDevices
        else manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()

    private fun known(infos: List<AudioDeviceInfo>) = infos.mapNotNull { d -> kind(d)?.let { AudioDevice(d.id, it) } }

    private fun route() {
        if (!active || away) return
        val infos = available()
        while (true) {
            val chosen = Routing.choose(known(infos), newest, failed) ?: return
            if (chosen == current) return
            val ok = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                runCatching { manager.setCommunicationDevice(infos.first { it.id == chosen.id }) }.getOrDefault(false)
            } else {
                legacy(chosen)
                true
            }
            if (!ok) { failed += chosen.id; continue }
            current = chosen
            output = chosen.kind.output
            handler.removeCallbacks(late)
            // Asked for is not there yet: it is believed, and looked at again.
            if (watch.choose(chosen)) {
                // One that has the sound already is not reported again, and would pass for one that never came.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) watch.now(manager.communicationDevice?.id)
                if (!watch.settled) handler.postDelayed(late, HEADSET_MS)
            }
            Log.i(TAG, "output ${chosen.kind}${if (watch.settled) "" else ", asked for"}")
            return
        }
    }

    private val late = Runnable { if (active && !away) watch.late()?.let(::gone) }

    /** On the audio thread: which device the system says has the sound. */
    private fun reported(id: Int?) {
        if (!active || away) return
        watch.now(id)?.let { return gone(it) }
        if (watch.settled) handler.removeCallbacks(late)
    }

    /** The headset did not come, or its voice link closed: on with the next best, and that is what is told. */
    private fun gone(device: AudioDevice) {
        Log.w(TAG, "the headset's voice link is not there")
        failed += device.id
        route()
    }

    // ---------- from Android 12 on ----------

    private val changed by lazy { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) changedListener() else error("Android 12 and later") }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun changedListener() = AudioManager.OnCommunicationDeviceChangedListener { d -> handler.post { reported(d?.id) } }

    // ---------- before Android 12 ----------

    @Suppress("DEPRECATION")
    private fun legacy(device: AudioDevice?) {
        val bluetooth = device?.kind?.output == Output.BLUETOOTH
        if (bluetooth) {
            manager.isSpeakerphoneOn = false
            manager.startBluetoothSco()
            manager.isBluetoothScoOn = true
        } else {
            if (current?.kind?.output == Output.BLUETOOTH || device == null) {
                manager.isBluetoothScoOn = false
                manager.stopBluetoothSco()
            }
            manager.isSpeakerphoneOn = device?.kind == DeviceKind.SPEAKER
        }
    }

    private val sco = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1)) {
                AudioManager.SCO_AUDIO_STATE_CONNECTED -> reported(current?.id)
                // Sent once on registering as well, before there is anything to lose.
                AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> reported(null)
            }
        }
    }

    private companion object {
        const val HEADSET_MS = 6_000L
        /** How long a start waits for the headset's voice link: most open within one or two seconds. */
        const val SETTLE_MS = 3_000L
        const val BUSY_POLL_MS = 2_000L
        const val AFTER_CALL_MS = 1_500L
    }
}
