package com.mitrevstudio.agentdeck.voice.service

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.mitrevstudio.agentdeck.voice.Graph
import com.mitrevstudio.agentdeck.voice.R
import com.mitrevstudio.agentdeck.voice.Texts
import com.mitrevstudio.agentdeck.voice.core.Problem
import com.mitrevstudio.agentdeck.voice.core.VoiceState
import com.mitrevstudio.agentdeck.voice.graph
import com.mitrevstudio.agentdeck.voice.store.Language
import com.mitrevstudio.agentdeck.voice.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Keeps a conversation alive with the screen off, and - if the user asked for any of it - waits between conversations
 * for a headset's button, the wake word or a session's news. The conversation itself is the controller's; this holds
 * what Android wants held: the foreground notification, the CPU, and the media session that headsets talk to.
 *
 * On watch it stays, with its microphone, and holds no CPU. An app with a foreground service keeps its network in Doze
 * (developer.android.com, "Power management restrictions"), so the computer's word arrives and wakes the processor by
 * itself; whatever handles it asks for more time (Processor). Timers stand still while the processor sleeps, so a link
 * that died in silence is found by an alarm: every ten minutes, of the kind Doze lets through (up to seven an hour).
 *
 * The microphone type has to be taken while the app is on the screen (Android 14): a service started so may use the
 * microphone later, with the screen off. One that Android brought back by itself may not, and says so when asked.
 */
class VoiceService : Service() {
    private lateinit var graph: Graph
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var session: MediaSession
    private lateinit var cpu: PowerManager.WakeLock
    private lateinit var wifi: WifiManager.WifiLock
    private var ending: Job? = null
    private var endingWatched = false
    private var guarded = false
    private var hasMicrophone = false
    private var shown: Pair<VoiceState, Boolean>? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun attachBaseContext(base: Context) = super.attachBaseContext(Language.wrap(base, base.graph.settings))

    override fun onCreate() {
        super.onCreate()
        graph = applicationContext.graph
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW).apply {
                description = getString(R.string.channel_text)
                lockscreenVisibility = NotificationCompat.VISIBILITY_PUBLIC // it says a state, nothing more
            },
        )
        cpu = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AgentDeckVoice:conversation").apply { setReferenceCounted(false) }
        @Suppress("DEPRECATION") // the newer mode works only with the screen on
        wifi = applicationContext.getSystemService(WifiManager::class.java).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "AgentDeckVoice:conversation").apply { setReferenceCounted(false) }
        session = MediaSession(this, "AgentDeckVoice").apply {
            setCallback(buttons)
            isActive = true
        }
        ContextCompat.registerReceiver(this, guard, IntentFilter(ACTION_GUARD), ContextCompat.RECEIVER_NOT_EXPORTED)
        ContextCompat.registerReceiver(this, unlocked, IntentFilter(Intent.ACTION_USER_PRESENT), ContextCompat.RECEIVER_NOT_EXPORTED)
        scope.launch { graph.controller.state.collect(::onState) }
        scope.launch {
            graph.settings.options.collect {
                ending?.cancel() // decided again, by what the user wants now
                ending = null
                onState(graph.controller.state.value)
            }
        }
        graph.useLink(LINK_USER)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val inFront = goForeground(fromScreen = intent?.getBooleanExtra(FROM_SCREEN, false) == true)
        when (intent?.action) {
            ACTION_TALK, ACTION_TAP -> when {
                !graph.controller.state.value.active && (!inFront || (!hasMicrophone && graph.microphoneAllowed)) ->
                    graph.controller.refused(Problem.OPEN_THE_APP)
                intent.action == ACTION_TAP -> graph.controller.tap()
                else -> graph.controller.start()
            }
            ACTION_END -> graph.controller.end()
        }
        onState(graph.controller.state.value)
        // Always: a watch may begin at any time later. Brought back with nothing to do, onState ends it again.
        return START_STICKY
    }

    private val guard = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            guarded = false
            graph.controller.check()
            onState(graph.controller.state.value)
        }
    }

    private val unlocked = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { graph.controller.unlocked() }
    }

    private fun guard(on: Boolean) {
        if (guarded == on) return
        guarded = on
        val alarms = getSystemService(AlarmManager::class.java)
        val alarm = PendingIntent.getBroadcast(this, 0, Intent(ACTION_GUARD).setPackage(packageName), PendingIntent.FLAG_IMMUTABLE)
        if (on) alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + GUARD_MS, alarm) else alarms.cancel(alarm)
    }

    /**
     * Only a start from the app's own screen gives the microphone. Android 11-13 let a service they brought back take
     * the type as well, and then hand it silence.
     */
    private fun goForeground(fromScreen: Boolean): Boolean {
        if (hasMicrophone) return true
        val notification = notification(graph.controller.state.value)
        val media = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else 0
        val microphone = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
        if (fromScreen && graph.microphoneAllowed) {
            try {
                ServiceCompat.startForeground(this, NOTIFICATION, notification, media or microphone)
                hasMicrophone = true
                graph.microphoneService = true
                return true
            } catch (e: Exception) { // SecurityException, ForegroundServiceStartNotAllowedException: not from the background
                Log.w(TAG, "no microphone from the background: ${e.javaClass.simpleName}")
            }
        }
        return try {
            ServiceCompat.startForeground(this, NOTIFICATION, notification, media)
            true
        } catch (e: Exception) {
            Log.w(TAG, "not in the foreground: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun onState(s: VoiceState) {
        if (s.active) {
            ending?.cancel()
            ending = null
            cpu.acquire(MAX_CONVERSATION_MS)
            if (!wifi.isHeld) wifi.acquire()
        } else {
            if (wifi.isHeld) wifi.release()
            // A little longer than the conversation: the last sound and the last word are said with the screen off too.
            // (Again when a watch ends: nothing else would let the service go then.)
            if (ending == null || endingWatched != s.watching) {
                ending?.cancel()
                endingWatched = s.watching
                ending = scope.launch {
                    delay(AFTER_MS)
                    withTimeoutOrNull(LAST_WORD_MS) { graph.sounds.speaking.first { !it } }
                    if (cpu.isHeld) cpu.release()
                    if (!graph.settings.now.standby && !graph.controller.state.value.watching) stopSelf()
                }
            }
        }
        guard(s.watching)
        // Between conversations only for whoever wants the button: or it would be taken from the music player.
        session.isActive = s.active || graph.settings.now.headsetButton
        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or PlaybackState.ACTION_SKIP_TO_NEXT)
                .setState(if (s.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f)
                .build(),
        )
        val looks = VoiceState(s.phase, s.muted, s.held, s.deaf, s.linkLost, s.reconnecting, problem = s.problem, awaited = s.awaited, watchesAll = s.watchesAll) to hasMicrophone
        if (looks != shown) {
            shown = looks
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(s))
        }
    }

    private fun notification(s: VoiceState) = NotificationCompat.Builder(this, CHANNEL).apply {
        setSmallIcon(R.drawable.ic_voice)
        setOngoing(true)
        setSilent(true)
        setShowWhen(false)
        setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        if (s.active) {
            setContentIntent(PendingIntent.getActivity(this@VoiceService, 0, Intent(this@VoiceService, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
            setContentTitle(getString(Texts.title(s.copy(working = false, confirming = false))))
            addAction(0, getString(Texts.action(s)), command(ACTION_TAP))
            addAction(0, getString(R.string.action_end), command(ACTION_END))
        } else if (s.watching) {
            setContentIntent(PendingIntent.getActivity(this@VoiceService, 1, MainActivity.start(this@VoiceService), PendingIntent.FLAG_IMMUTABLE))
            setContentTitle(getString(Texts.title(s)))
            setContentText(if (hasMicrophone) Texts.watching(resources, s) else getString(R.string.watch_no_microphone))
            val talk = if (hasMicrophone) command(ACTION_TAP) else PendingIntent.getActivity(this@VoiceService, 2, MainActivity.talk(this@VoiceService), PendingIntent.FLAG_IMMUTABLE)
            addAction(0, getString(Texts.action(s)), talk)
            addAction(0, getString(R.string.action_end_watch), command(ACTION_END))
        } else {
            setContentIntent(PendingIntent.getActivity(this@VoiceService, 1, MainActivity.start(this@VoiceService), PendingIntent.FLAG_IMMUTABLE))
            setContentTitle(getString(if (s.problem != null) Texts.of(s.problem) else R.string.standby_title))
            setContentText(getString(R.string.standby_text))
            // By way of the screen: only from there may Android give the microphone.
            addAction(0, getString(R.string.action_start), PendingIntent.getActivity(this@VoiceService, 2, MainActivity.talk(this@VoiceService), PendingIntent.FLAG_IMMUTABLE))
        }
    }.build()

    private fun command(action: String) =
        PendingIntent.getService(this, 0, Intent(this, VoiceService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE)

    /**
     * A headset's button. Some send one key for everything, others "play" or "pause" by what they think is going on
     * (they are told by the playback state): one press turns it round either way, and a "pause" never starts anything.
     * Two presses (most headsets send "next") or stop: end.
     */
    private val buttons = object : MediaSession.Callback() {
        override fun onMediaButtonEvent(intent: Intent): Boolean {
            val key = @Suppress("DEPRECATION") intent.getParcelableExtra<KeyEvent>(Intent.EXTRA_KEY_EVENT) ?: return false
            val press: () -> Unit = when (key.keyCode) {
                KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> { -> begins(graph.controller::tap) }
                KeyEvent.KEYCODE_MEDIA_PLAY -> ::onPlay
                KeyEvent.KEYCODE_MEDIA_PAUSE -> ::onPause
                KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_STOP -> ::onStop
                else -> return super.onMediaButtonEvent(intent)
            }
            if (key.action != KeyEvent.ACTION_DOWN || key.repeatCount > 0) return true
            Log.i(TAG, "headset button")
            press()
            return true
        }
        /**
         * Any app may send these keys. A headset's come through the system; from an app they may only silence and end,
         * never open the microphone.
         */
        private val bySystem get() = runCatching { session.currentControllerInfo.uid % UIDS_PER_USER < Process.FIRST_APPLICATION_UID }.getOrDefault(true)
        private fun begins(how: () -> Unit) = if (!bySystem) Log.i(TAG, "a key from an app, passed over").let {} else if (graph.controller.state.value.active || hasMicrophone) how() else graph.controller.refused(Problem.OPEN_THE_APP)
        override fun onPlay() = begins(graph.controller::play)
        override fun onPause() = graph.controller.pause()
        override fun onStop() = graph.controller.end()
        override fun onSkipToNext() = graph.controller.end()
    }

    /** Swiped away from the recent apps: the user is done talking. A watch goes on, as its notification says. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        graph.controller.quit()
    }

    override fun onDestroy() {
        graph.microphoneService = false
        graph.controller.quit() // whatever stopped the service, no conversation goes on without it
        scope.cancel()
        guard(false)
        unregisterReceiver(guard)
        unregisterReceiver(unlocked)
        session.isActive = false
        session.release()
        if (cpu.isHeld) cpu.release()
        if (wifi.isHeld) wifi.release()
        graph.dropLink(LINK_USER)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "VoiceService"
        private const val UIDS_PER_USER = 100_000
        private const val CHANNEL = "conversation"
        private const val NOTIFICATION = 1
        private const val LINK_USER = "service"
        private const val AFTER_MS = 12_000L
        private const val LAST_WORD_MS = 40_000L
        private const val FROM_SCREEN = "fromScreen"
        private const val MAX_CONVERSATION_MS = 6 * 60 * 60 * 1000L

        private const val GUARD_MS = 10 * 60 * 1000L

        private const val ACTION_GUARD = "com.mitrevstudio.agentdeck.voice.GUARD"
        private const val ACTION_TALK = "com.mitrevstudio.agentdeck.voice.TALK"
        private const val ACTION_TAP = "com.mitrevstudio.agentdeck.voice.TAP"
        private const val ACTION_END = "com.mitrevstudio.agentdeck.voice.END"

        /** Starts talking, or opens the microphone of a muted conversation. Only from the screen. */
        fun talk(context: Context) = send(context, ACTION_TALK)
        /** The button: also takes a conversation over. */
        fun tap(context: Context) = send(context, ACTION_TAP)

        /** From the screen, so that the waiting service has the right to the microphone from the start. */
        fun standBy(context: Context) = send(context, null)

        private fun send(context: Context, action: String?) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, VoiceService::class.java).setAction(action).putExtra(FROM_SCREEN, true))
            } catch (e: IllegalStateException) { // from the background
                Log.w(TAG, "service not started: ${e.javaClass.simpleName}")
                if (action != null) context.graph.controller.refused(Problem.OPEN_THE_APP)
            }
        }
    }
}
