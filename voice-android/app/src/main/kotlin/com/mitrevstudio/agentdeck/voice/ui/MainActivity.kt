package com.mitrevstudio.agentdeck.voice.ui

import android.Manifest
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import com.mitrevstudio.agentdeck.voice.Graph
import com.mitrevstudio.agentdeck.voice.core.Arrival
import com.mitrevstudio.agentdeck.voice.core.Problem
import com.mitrevstudio.agentdeck.voice.graph
import com.mitrevstudio.agentdeck.voice.service.VoiceService
import com.mitrevstudio.agentdeck.voice.store.Language
import kotlinx.coroutines.launch

/**
 * The one screen, and the way in for everything that starts a conversation: the icon, the assistant gesture, a
 * headset's long press, the tile and the notification. Android gives the microphone to what is on the screen, so all
 * of them come through here - also over the lock screen, unless the user turned that off.
 */
class MainActivity : ComponentActivity() {
    private lateinit var graph: Graph
    private var shown by mutableStateOf(Screen.TALK)
    private var screen: Screen
        get() = shown
        set(value) { shown = value; overLock() }
    private var blocked = false
    /** The permission was asked for in order to talk, not for something in the settings. */
    private var startWhenAllowed = false

    private enum class Screen { TALK, SETUP, SETTINGS }

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val start = startWhenAllowed
        startWhenAllowed = false
        if (graph.microphoneAllowed) { if (start) VoiceService.talk(this) else VoiceService.standBy(this) }
        else if (Manifest.permission.RECORD_AUDIO in result) {
            // Refused for good, Android does not ask again: then the next tap leads to the system's own page.
            blocked = !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
            graph.controller.refused(Problem.NO_MICROPHONE_PERMISSION)
        }
    }

    override fun attachBaseContext(base: Context) = super.attachBaseContext(Language.wrap(base, base.graph.settings))

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        graph = applicationContext.graph
        enableEdgeToEdge(SystemBarStyle.dark(0), SystemBarStyle.dark(0))
        startWhenAllowed = savedInstanceState?.getBoolean(START) == true
        lifecycleScope.launch { graph.settings.options.collect { overLock() } }
        screen = savedInstanceState?.getString(SCREEN)?.let(Screen::valueOf) ?: if (graph.home == null) Screen.SETUP else Screen.TALK
        setContent {
            VoiceTheme {
                CompositionLocalProvider(LocalContentColor provides Ink.text, LocalTextStyle provides MaterialTheme.typography.bodyLarge) {
                    Box(Modifier.fillMaxSize().background(Ink.background)) {
                        when (screen) {
                            Screen.TALK -> {
                                val state by graph.controller.state.collectAsState()
                                TalkScreen(state, graph.controller::levels, ::tap, { graph.controller.hold() }) { unlocked { screen = Screen.SETTINGS } }
                            }
                            Screen.SETUP -> SetupScreen(graph, if (graph.home == null) null else { { screen = Screen.TALK } }) { screen = Screen.TALK; graph.controller.end() }
                            Screen.SETTINGS -> SettingsScreen(
                                graph,
                                onBack = { screen = if (graph.home == null) Screen.SETUP else Screen.TALK },
                                onAdd = { screen = Screen.SETUP },
                                onStandby = { if (graph.microphoneAllowed || !graph.settings.now.headsetButton) VoiceService.standBy(this@MainActivity) else askForPermissions(start = false) },
                                onLanguage = ::recreate,
                            )
                        }
                    }
                }
            }
        }
        // Not when Android rebuilds the screen (rotation, a process it had ended): nobody asked to talk then.
        if (savedInstanceState == null) arrived(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        arrived(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(SCREEN, screen.name)
        outState.putBoolean(START, startWhenAllowed)
    }

    override fun onStart() {
        super.onStart()
        graph.useLink(LINK_USER)
        // Started from here it has the right to the microphone; Android may have ended the last one.
        if ((graph.settings.now.standby || graph.controller.state.value.watching) && graph.home != null) VoiceService.standBy(this)
    }

    override fun onStop() {
        graph.dropLink(LINK_USER)
        super.onStop()
    }

    private fun arrived(intent: Intent) {
        val why = Arrival.of(intent.action, intent.hasCategory(Intent.CATEGORY_LAUNCHER), intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0,
            own = intent.component?.className == OWN)
        if (graph.home == null || why == Arrival.LOOK) return
        val active = graph.controller.state.value.active
        when (why) {
            Arrival.TALK -> { screen = Screen.TALK; if (active) graph.controller.start() else begin() }
            Arrival.START -> { screen = Screen.TALK; if (!active) begin() }
            else -> if (!active && screen == Screen.TALK && graph.settings.now.connectOnOpen) begin()
        }
    }

    private fun begin(how: () -> Unit = { VoiceService.talk(this) }) {
        if (graph.lockedOut) return unlocked { begin(how) }
        if (graph.microphoneAllowed) how() else askForPermissions(start = true)
    }

    /** Over a lock only the talk screen, and only while the user wants it: the settings and the pairing never. */
    private fun overLock() {
        val on = shown == Screen.TALK && graph.settings.now.overLockScreen
        setShowWhenLocked(on)
        setTurnScreenOn(on)
    }

    private fun tap() {
        val state = graph.controller.state.value
        when {
            state.active -> graph.controller.tap()
            state.problem == Problem.NOT_PAIRED || state.problem == Problem.UNPAIRED || graph.home == null -> unlocked { screen = Screen.SETUP }
            else -> begin { VoiceService.tap(this) }
        }
    }

    private fun askForPermissions(start: Boolean) {
        if (blocked) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
            return
        }
        startWhenAllowed = start
        permissions.launch(
            listOfNotNull(
                Manifest.permission.RECORD_AUDIO,
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) Manifest.permission.POST_NOTIFICATIONS else null,
            ).toTypedArray(),
        )
    }

    /** The settings and the pairing are not for whoever picks up a locked phone. */
    private fun unlocked(then: () -> Unit) {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) return then()
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() { override fun onDismissSucceeded() = then() })
    }

    companion object {
        private const val LINK_USER = "screen"
        private const val SCREEN = "screen"
        private const val START = "start"
        /** This screen under a name that no other app can open (the manifest's alias): what comes by it is our own. */
        private const val OWN = "com.mitrevstudio.agentdeck.voice.ui.OwnActivity"

        /** Opens the screen and starts talking. */
        fun talk(context: Context): Intent =
            Intent().setClassName(context, OWN).setAction(Arrival.TALK_ACTION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        /** Opens the screen; starts talking if nothing is on, and changes nothing if something is. */
        fun start(context: Context): Intent = talk(context).setAction(Arrival.START_ACTION)
    }
}
