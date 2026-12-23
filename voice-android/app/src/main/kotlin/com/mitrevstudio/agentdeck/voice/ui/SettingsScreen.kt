package com.mitrevstudio.agentdeck.voice.ui

import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.mitrevstudio.agentdeck.voice.BuildConfig
import com.mitrevstudio.agentdeck.voice.Graph
import com.mitrevstudio.agentdeck.voice.R
import com.mitrevstudio.agentdeck.voice.core.Cue
import com.mitrevstudio.agentdeck.voice.link.Peer
import com.mitrevstudio.agentdeck.voice.store.Language
import com.mitrevstudio.agentdeck.voice.store.Options
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(graph: Graph, onBack: () -> Unit, onAdd: () -> Unit, onStandby: () -> Unit, onLanguage: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val options by graph.settings.options.collectAsState()
    val peers by graph.peers.collectAsState()
    val nodes by graph.mesh.nodes.collectAsState()
    var forgetting by remember { mutableStateOf<Peer?>(null) }
    BackHandler { onBack() }

    /** One of those that need the waiting service: it is started from here, while the app is on the screen. */
    fun change(how: (Options) -> Options) { graph.settings.change(how); if (graph.settings.now.standby) onStandby() }

    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 16.dp)) {
        Text(stringResource(R.string.action_settings), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })

        Heading(R.string.settings_computer)
        val relays = nodes.filter { it.relayOnly }.map { it.id }
        Column(Modifier.selectableGroup()) {
            for (p in peers.filter { it.id !in relays }) {
                val name = p.name.ifEmpty { stringResource(R.string.setup_name_unknown) }
                val online = nodes.any { it.id == p.id && it.online }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Choice(name, p.id == graph.home, Modifier.weight(1f), stringResource(if (online) R.string.settings_online else R.string.settings_offline)) {
                        graph.settings.change { it.copy(home = p.id) }
                    }
                    val label = stringResource(R.string.settings_forget_named, name)
                    TextButton({ forgetting = p }, Modifier.heightIn(min = 56.dp).semantics { contentDescription = label }) { Text(stringResource(R.string.settings_forget)) }
                }
            }
        }
        BigButton(stringResource(R.string.settings_add), Modifier.fillMaxWidth(), onClick = onAdd)

        Heading(R.string.settings_start)
        Toggle(R.string.settings_open, null, options.connectOnOpen) { v -> graph.settings.change { it.copy(connectOnOpen = v) } }
        Toggle(R.string.settings_lock, R.string.settings_lock_text, options.overLockScreen) { v -> graph.settings.change { it.copy(overLockScreen = v) } }
        Toggle(R.string.settings_headset, R.string.settings_headset_text, options.headsetButton) { v -> change { it.copy(headsetButton = v) } }
        BigButton(stringResource(R.string.settings_assistant), Modifier.fillMaxWidth().padding(top = 8.dp)) {
            runCatching { context.startActivity(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)) }
                .onFailure { runCatching { context.startActivity(Intent(Settings.ACTION_SETTINGS)) } }
        }
        Text(stringResource(R.string.settings_assistant_text), Modifier.padding(top = 6.dp), color = Ink.quiet, style = MaterialTheme.typography.bodyMedium)

        Heading(R.string.settings_between)
        Toggle(R.string.settings_watch, R.string.settings_watch_text, options.watch) { v -> graph.settings.change { it.copy(watch = v) } }
        if (options.watch) {
            val after = stringResource(R.string.settings_watch_after)
            Text(after, Modifier.padding(top = 8.dp))
            Column(Modifier.selectableGroup()) {
                for (s in listOf(15, 30, 60, 120)) {
                    Choice(pluralStringResource(R.plurals.settings_seconds, s, s), options.watchAfterS == s, Modifier.fillMaxWidth()) { graph.settings.change { it.copy(watchAfterS = s) } }
                }
            }
        }
        Toggle(R.string.settings_brief, R.string.settings_brief_text, options.brief) { v -> graph.settings.change { it.copy(brief = v) } }
        Toggle(R.string.settings_notices, R.string.settings_notices_text, options.notices) { v -> change { it.copy(notices = v) } }

        Heading(R.string.settings_feedback)
        val volume = stringResource(R.string.settings_volume)
        Text(volume)
        var sliding by remember { mutableFloatStateOf(options.volume) }
        Slider(sliding, { sliding = it }, Modifier.semantics { contentDescription = volume }, onValueChangeFinished = {
            graph.settings.change { it.copy(volume = sliding) }
            graph.sounds.cue(Cue.LISTENING)
        })
        Toggle(R.string.settings_haptics, null, options.haptics) { v -> graph.settings.change { it.copy(haptics = v) } }

        Heading(R.string.settings_language)
        Column(Modifier.selectableGroup()) {
            val now = Language.chosen(context, graph.settings)
            for ((tag, name) in listOf("" to stringResource(R.string.settings_language_system), "bg" to "Български", "en" to "English")) {
                Choice(name, now == tag, Modifier.fillMaxWidth()) { Language.choose(context, graph.settings, tag); if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) onLanguage() }
            }
        }

        Text(stringResource(R.string.settings_version, BuildConfig.VERSION_NAME), Modifier.padding(vertical = 24.dp), color = Ink.quiet, style = MaterialTheme.typography.bodyMedium)
        BigButton(stringResource(R.string.action_back), Modifier.fillMaxWidth(), onClick = onBack)
    }

    forgetting?.let { p ->
        AlertDialog(
            onDismissRequest = { forgetting = null },
            text = { Text(stringResource(R.string.settings_forget_ask, p.name)) },
            confirmButton = {
                TextButton({
                    forgetting = null
                    graph.scope.launch { runCatching { graph.mesh.forget(p.id) } }
                }) { Text(stringResource(R.string.settings_forget)) }
            },
            dismissButton = { TextButton({ forgetting = null }) { Text(stringResource(R.string.settings_cancel)) } },
        )
    }
}

@Composable
private fun Heading(text: Int) = Text(
    stringResource(text), Modifier.padding(top = 28.dp, bottom = 8.dp).semantics { heading() }, style = MaterialTheme.typography.titleMedium, color = Ink.accent,
)

@Composable
private fun Toggle(title: Int, text: Int?, on: Boolean, onChange: (Boolean) -> Unit) = Row(
    Modifier.fillMaxWidth().toggleable(on, role = Role.Switch, onValueChange = onChange).heightIn(min = 64.dp).padding(vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
) {
    Column(Modifier.weight(1f)) {
        Text(stringResource(title))
        if (text != null) Text(stringResource(text), color = Ink.quiet, style = MaterialTheme.typography.bodyMedium)
    }
    Switch(on, onCheckedChange = null)
}

@Composable
private fun Choice(name: String, chosen: Boolean, modifier: Modifier, note: String? = null, onClick: () -> Unit) = Row(
    modifier.selectable(chosen, role = Role.RadioButton, onClick = onClick).heightIn(min = 60.dp),
    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
) {
    RadioButton(chosen, onClick = null)
    Column {
        Text(name)
        if (note != null) Text(note, color = Ink.quiet, style = MaterialTheme.typography.bodyMedium)
    }
}
