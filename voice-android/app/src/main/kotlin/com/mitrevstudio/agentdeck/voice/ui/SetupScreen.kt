package com.mitrevstudio.agentdeck.voice.ui

import android.Manifest
import android.content.ClipboardManager
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.mitrevstudio.agentdeck.voice.Graph
import com.mitrevstudio.agentdeck.voice.R
import com.mitrevstudio.agentdeck.voice.core.Address
import com.mitrevstudio.agentdeck.voice.core.Phrase
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Peer

/** Pairing: scan, paste, or type an address and a code. [onDone] once there is a computer to talk to. */
@Composable
fun SetupScreen(graph: Graph, onBack: (() -> Unit)?, onDone: () -> Unit) {
    val context = LocalContext.current
    val peers by graph.peers.collectAsState()
    var scanning by rememberSaveable { mutableStateOf(false) }
    var manual by rememberSaveable { mutableStateOf(false) }
    var address by rememberSaveable { mutableStateOf("") }
    var code by rememberSaveable { mutableStateOf("") }
    val pairing by graph.pairing.state.collectAsState()
    val busy = pairing.busy
    val choices = pairing.paired.takeIf { it.size > 1 }.orEmpty()
    val problem = pairing.problem ?: R.string.problem_keys.takeIf { graph.keysUnreadable }

    fun fail(text: Int) = graph.pairing.failed(text)
    fun pair(how: suspend (MeshClient) -> List<Peer>) = graph.pairing.start(how)

    fun choose(id: String) {
        graph.pairing.taken()
        graph.settings.change { it.copy(home = id) }
        val name = graph.peers.value.firstOrNull { it.id == id }?.name.orEmpty()
        graph.speak(Phrase.Paired(name.ifEmpty { context.getString(R.string.setup_name_unknown) }))
        onDone()
    }

    LaunchedEffect(pairing.paired) { pairing.paired.singleOrNull()?.let(::choose) }

    fun byAddress() {
        if (code.isBlank()) return
        val at = Address.parse(address)
        if (at == null) fail(R.string.setup_bad_address) else pair { mesh -> listOf(mesh.pairDirect(at.host, at.port, code.trim())) }
    }

    val camera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) scanning = true else fail(R.string.scan_no_camera)
    }

    BackHandler(scanning || onBack != null) { if (scanning) scanning = false else onBack?.invoke() }

    if (scanning) {
        Column(Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text(stringResource(R.string.scan_title), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
            Text(stringResource(R.string.scan_help), color = Ink.quiet)
            Box(Modifier.weight(1f).fillMaxWidth()) {
                Scanner(
                    accept = Address::looksLikePayload,
                    onFound = { text -> scanning = false; pair { it.pairAll(text) } },
                    onNoCamera = { scanning = false; fail(R.string.scan_no_camera) },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            BigButton(stringResource(R.string.action_back), Modifier.fillMaxWidth()) { scanning = false }
        }
        return
    }

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (choices.isNotEmpty()) {
            Text(stringResource(R.string.setup_choose), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
            for (peer in peers.filter { it.id in choices }) {
                BigButton(peer.name.ifEmpty { stringResource(R.string.setup_name_unknown) }, Modifier.fillMaxWidth()) { choose(peer.id) }
            }
            return@Column
        }
        Text(stringResource(R.string.setup_title), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() })
        Text(stringResource(R.string.setup_where), color = Ink.quiet)
        val said = if (busy) R.string.setup_pairing else problem
        if (said != null) Text(stringResource(said), color = Ink.accent, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive })
        BigButton(stringResource(R.string.setup_scan), Modifier.fillMaxWidth(), main = true, enabled = !busy) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) scanning = true
            else camera.launch(Manifest.permission.CAMERA)
        }
        BigButton(stringResource(R.string.setup_paste), Modifier.fillMaxWidth(), enabled = !busy) {
            val text = context.getSystemService(ClipboardManager::class.java).primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
            if (Address.looksLikePayload(text)) pair { it.pairAll(text) } else fail(R.string.setup_paste_empty)
        }
        if (!manual) BigButton(stringResource(R.string.setup_manual), Modifier.fillMaxWidth(), enabled = !busy) { manual = true }
        else {
            OutlinedTextField(
                address, { address = it }, Modifier.fillMaxWidth(), singleLine = true,
                label = { Text(stringResource(R.string.setup_address)) }, placeholder = { Text(stringResource(R.string.setup_address_example)) },
                keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, KeyboardType.Uri, ImeAction.Next),
            )
            OutlinedTextField(
                code, { code = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text(stringResource(R.string.setup_code)) },
                keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, KeyboardType.Password, ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { byAddress() }),
            )
            BigButton(stringResource(R.string.setup_pair), Modifier.fillMaxWidth(), enabled = !busy && code.isNotBlank()) { byAddress() }
        }
        if (onBack != null) BigButton(stringResource(R.string.action_back), Modifier.fillMaxWidth()) { onBack() }
    }
}
