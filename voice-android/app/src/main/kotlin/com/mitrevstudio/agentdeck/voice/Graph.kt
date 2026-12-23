package com.mitrevstudio.agentdeck.voice

import android.Manifest
import android.app.Application
import android.app.KeyguardManager
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.mitrevstudio.agentdeck.voice.audio.AudioRouter
import com.mitrevstudio.agentdeck.voice.audio.LocalVoice
import com.mitrevstudio.agentdeck.voice.audio.Sounds
import com.mitrevstudio.agentdeck.voice.audio.WebRtc
import com.mitrevstudio.agentdeck.voice.core.Conditions
import com.mitrevstudio.agentdeck.voice.core.ConversationController
import com.mitrevstudio.agentdeck.voice.core.Phrase
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Peer
import com.mitrevstudio.agentdeck.voice.link.createMeshClient
import com.mitrevstudio.agentdeck.voice.service.NoticeTeller
import com.mitrevstudio.agentdeck.voice.service.Processor
import com.mitrevstudio.agentdeck.voice.store.Language
import com.mitrevstudio.agentdeck.voice.store.PhoneKeys
import com.mitrevstudio.agentdeck.voice.store.SecretStore
import com.mitrevstudio.agentdeck.voice.store.Settings
import com.mitrevstudio.agentdeck.voice.store.Watches
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.util.concurrent.Executors

/** Everything that lives as long as the process: the link, the conversation, the sound. */
class Graph(private val app: Application) {
    /** The conversation's thread. One: see [ConversationController]. */
    val scope = CoroutineScope(
        SupervisorJob() + Executors.newSingleThreadExecutor { Thread(it, "voice-main") }.asCoroutineDispatcher() +
            CoroutineExceptionHandler { _, e -> Log.e(TAG, "failed: ${e.javaClass.simpleName}", e) },
    )

    val settings = Settings(app)
    private val keys = PhoneKeys(SecretStore(app)) { Log.w(TAG, it) }
    val keysUnreadable: Boolean get() = keys.unreadable
    private val _peers = MutableStateFlow(keys.peers)
    val peers: StateFlow<List<Peer>> = _peers.asStateFlow()

    val mesh: MeshClient = Debug.mesh(app) { rtc } ?: createMeshClient(
        identity = keys.identity,
        peers = _peers.value,
        name = Build.MODEL.orEmpty().ifEmpty { "Android" },
        version = BuildConfig.VERSION_NAME,
        onPeersChanged = { list ->
            keys.keep(list)
            _peers.value = list
        },
        log = {}, // its lines name the computers
    )

    private val connectivity = app.getSystemService(ConnectivityManager::class.java)
    internal val rtc = WebRtc(app)
    private val router = AudioRouter(app) { mine, forGood -> controller.audioFocus(mine, forGood) }
    private val voice = LocalVoice(app, { Language.spoken(app, settings) }, { router.inCall }) { phrase, language ->
        Texts.spoken(Language.within(app, language).resources, phrase)
    }
    val sounds = Sounds(app, voice, { router.inCall }, { settings.now.volume }, { settings.now.haptics })

    /** Set by the service: it runs in the foreground with the right to the microphone. */
    @Volatile var microphoneService = false

    /** Locked, and the user does not want conversations started then. (Only a lock that asks for something counts.) */
    val lockedOut: Boolean
        get() = !settings.now.overLockScreen && locked

    private val locked: Boolean
        get() = app.getSystemService(KeyguardManager::class.java).isDeviceLocked

    val microphoneAllowed: Boolean
        get() = ContextCompat.checkSelfPermission(app, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    val controller: ConversationController = ConversationController(
        scope, mesh,
        object : Conditions {
            override val home get() = this@Graph.home
            override val microphoneAllowed get() = this@Graph.microphoneAllowed
            // No more than that there is one: the system's own probe is blocked on some networks that work.
            override val networkUp get() = connectivity.activeNetwork != null
            override val lockedOut get() = this@Graph.lockedOut
            override val locked get() = this@Graph.locked
            override val keysUnreadable get() = keys.unreadable
            override val locale get() = Language.spoken(app, settings)
            override val mayListen get() = microphoneService
            override val watchAfterS get() = settings.now.run { if (watch) watchAfterS else null }
            override val brief get() = settings.now.brief
        },
        rtc, router, sounds, Processor(app), Watches(app), SystemClock::elapsedRealtime,
    ) { Log.i("VoiceTalk", it) }

    private val notices = NoticeTeller(scope, mesh, controller.state, { home }, { settings.now.notices }, settings.options, sounds)

    /** The computer to talk to: the chosen one while it is paired, else the first that is no mere relay. */
    val home: String?
        get() {
            val paired = _peers.value.ifEmpty { Debug.peers(mesh) }
            val relays = mesh.nodes.value.filter { it.relayOnly }.map { it.id }.toSet()
            val computers = paired.filter { it.id !in relays }
            return (computers.firstOrNull { it.id == settings.now.home } ?: computers.firstOrNull { it.kind == "desktop" } ?: computers.firstOrNull())?.id
        }

    val pairing = Pairing(scope, mesh, sounds)

    /** Said by the phone's own voice, outlives the screen that asked. */
    fun speak(phrase: Phrase) { scope.launch { sounds.say(phrase) } }

    // ---------- the link: up while someone needs it ----------

    private val users = HashSet<String>()
    private var letGo: Job? = null

    @Synchronized
    fun useLink(user: String) {
        letGo?.cancel()
        if (users.isEmpty()) mesh.resume()
        users += user
    }

    @Synchronized
    fun dropLink(user: String) {
        users -= user
        if (users.isNotEmpty()) return
        letGo?.cancel()
        letGo = scope.launch {
            delay(LINGER_MS) // the app is often opened again within seconds
            synchronized(this@Graph) { if (users.isEmpty()) mesh.pause() }
        }
    }

    init {
        mesh.start()
        connectivity.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            private var current: Network? = null
            private var known = false
            override fun onAvailable(network: Network) {
                val changed = known && network != current
                val dead = known && current == null
                known = true
                current = network
                if (!changed) return
                Log.i(TAG, "network changed")
                // With the old network gone its links are gone too: no need to ask them first.
                mesh.retryNow(if (dead) mesh.nodes.value.map { it.id } else emptyList())
                controller.networkChanged()
            }
            override fun onLost(network: Network) {
                if (network != current) return
                current = null
                Log.i(TAG, "network lost")
                controller.networkLost()
            }
        })
        synchronized(this) { if (users.isEmpty()) dropLink("") }
        // A watch is nothing but its link, whoever else needs it or not.
        scope.launch { controller.state.map { it.watching }.distinctUntilChanged().collect { if (it) useLink("watch") else dropLink("watch") } }
    }

    /** What makes the first tap fast. Nothing here opens the microphone. */
    fun warm() {
        rtc.prewarm()
        scope.launch { voice.warm() }
        notices.start()
    }

    private companion object {
        const val TAG = "Voice"
        const val LINGER_MS = 30_000L
    }
}
