package com.mitrevstudio.agentdeck.voice.ui

import android.provider.Settings
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemGestures
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEventTimeoutCancellationException
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.mitrevstudio.agentdeck.voice.R
import com.mitrevstudio.agentdeck.voice.Texts
import com.mitrevstudio.agentdeck.voice.core.Face
import com.mitrevstudio.agentdeck.voice.core.Levels
import com.mitrevstudio.agentdeck.voice.core.Press
import com.mitrevstudio.agentdeck.voice.core.VoiceState
import kotlin.math.PI
import kotlin.math.sin

private const val HOLD_MS = 850L

/**
 * The whole screen is one button: a tap starts, mutes and unmutes, a hold ends. What it shows only repeats what was
 * already heard. For TalkBack it is one button as well, with the state for a name, the tap and the hold as its
 * actions and the settings as a third one.
 */
@Composable
fun TalkScreen(state: VoiceState, levels: () -> Pair<Float, Float>, onTap: () -> Unit, onHold: () -> Unit, onSettings: () -> Unit) {
    val title = stringResource(Texts.title(state))
    val resources = LocalResources.current
    val hint = Texts.hint(state)?.let { stringResource(it) }.orEmpty().let { if (state.watching) "${Texts.watching(resources, state)} $it" else it }
    val tapLabel = stringResource(Texts.action(state))
    val endLabel = stringResource(if (state.watching) R.string.action_end_watch else R.string.action_end)
    val endable = state.active || state.watching
    val settingsLabel = stringResource(R.string.action_settings)
    val canHold by rememberUpdatedState(endable)
    val tap by rememberUpdatedState(onTap)
    val hold by rememberUpdatedState(onHold)
    var pressed by remember { mutableStateOf(false) }
    val dir = LocalLayoutDirection.current
    val edges by rememberUpdatedState(WindowInsets.systemGestures)

    Box(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .fillMaxSize()
                .pointerInput(dir) {
                    awaitEachGesture {
                        val down = awaitFirstDown()
                        if (Press.atEdge(
                                down.position.x, down.position.y, size.width, size.height,
                                edges.getLeft(this, dir), edges.getTop(this), edges.getRight(this, dir), edges.getBottom(this),
                            )
                        ) return@awaitEachGesture // the start of a swipe home or back
                        down.consume()
                        pressed = canHold
                        var cancelled = false
                        // The system that takes the finger away shows as an end somebody else has used up.
                        suspend fun AwaitPointerEventScope.up() {
                            while (true) {
                                val changes = awaitPointerEvent().changes
                                if (changes.none { it.pressed }) { cancelled = changes.any { it.isConsumed }; return }
                            }
                        }
                        // Any finger, anywhere, and it may slide: this is pressed without looking.
                        val held = try {
                            withTimeout(HOLD_MS) { up() }
                            false
                        } catch (_: PointerEventTimeoutCancellationException) { true }
                        pressed = false
                        when (Press.of(held, cancelled)) {
                            Press.TAP -> tap()
                            Press.HOLD -> hold()
                            Press.NOTHING -> Unit
                        }
                        if (held) up()
                    }
                }
                .clearAndSetSemantics {
                    role = Role.Button
                    contentDescription = if (title.last() in ".?!") "$title $hint" else "$title. $hint"
                    onClick(tapLabel) { onTap(); true }
                    if (endable) onLongClick(endLabel) { onHold(); true }
                    if (!state.active) customActions = listOf(CustomAccessibilityAction(settingsLabel) { onSettings(); true })
                },
        ) {
            BoxWithConstraints(Modifier.fillMaxSize().safeDrawingPadding()) {
                if (maxWidth > maxHeight) Row(Modifier.fillMaxSize().padding(24.dp), verticalAlignment = Alignment.CenterVertically) {
                    Orb(state, levels, pressed, Modifier.weight(1f).fillMaxHeight())
                    Words(state, title, hint, Modifier.weight(1f))
                } else Column(Modifier.fillMaxSize().padding(horizontal = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Orb(state, levels, pressed, Modifier.weight(1f).fillMaxWidth())
                    Words(state, title, hint, Modifier.fillMaxWidth().padding(bottom = 48.dp))
                }
            }
        }
        // Small and out of the way, and not there at all during a conversation: then the surface is one button.
        if (!state.active && state.face != Face.ENDING) SettingsButton(settingsLabel, Modifier.align(Alignment.TopEnd).safeDrawingPadding().padding(8.dp), onSettings)
    }
}

@Composable
private fun Words(state: VoiceState, title: String, hint: String, modifier: Modifier) =
    Column(modifier.verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        // A sentence about what went wrong is longer than a state: smaller, so that it stays on the screen.
        val long = state.face == Face.ERROR
        Text(title, style = if (long) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.headlineLarge, color = Ink.text, textAlign = TextAlign.Center)
        if (state.detail.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(state.detail.take(300), style = MaterialTheme.typography.bodyMedium, color = Ink.quiet, textAlign = TextAlign.Center)
        }
        Spacer(Modifier.height(12.dp))
        Text(hint, style = MaterialTheme.typography.bodyLarge, color = Ink.quiet, textAlign = TextAlign.Center)
    }

@Composable
private fun SettingsButton(label: String, modifier: Modifier, onClick: () -> Unit) =
    androidx.compose.material3.IconButton(onClick, modifier.size(64.dp).semantics { contentDescription = label }) {
        Canvas(Modifier.size(26.dp)) {
            val line = 2.4.dp.toPx()
            for ((i, at) in listOf(.7f, .3f, .6f).withIndex()) {
                val y = size.height * (.2f + .3f * i)
                drawLine(Ink.quiet, Offset(0f, y), Offset(size.width, y), line, StrokeCap.Round)
                drawCircle(Ink.background, 5.dp.toPx(), Offset(size.width * at, y))
                drawCircle(Ink.quiet, 5.dp.toPx(), Offset(size.width * at, y), style = Stroke(line))
            }
        }
    }

/**
 * A disc for the assistant's voice, a ring around it for the user's: both follow the real levels. Muted there is an
 * empty ring, so that the two can be told apart from across the room. Nothing moves when nothing happens, or when the
 * phone is set to no animations - except the voices, which are information.
 */
@Composable
private fun Orb(state: VoiceState, levels: () -> Pair<Float, Float>, pressed: Boolean, modifier: Modifier) {
    val context = LocalContext.current
    val still = remember { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
    var voice by remember { mutableFloatStateOf(0f) }
    var user by remember { mutableFloatStateOf(0f) }
    var breath by remember { mutableFloatStateOf(0f) }
    var held by remember { mutableFloatStateOf(0f) }

    LaunchedEffect(state.active) {
        if (!state.active) { voice = 0f; user = 0f; breath = 0f }
        while (state.active) withFrameNanos { t ->
            val (o, i) = levels()
            voice += (Levels.visible(o) - voice) * .3f
            user += (Levels.visible(i) - user) * .3f
            breath = if (still) 0f else sin(t / 1e9 * 2 * PI / 4.2).toFloat()
        }
    }
    LaunchedEffect(pressed) {
        held = 0f
        if (!pressed) return@LaunchedEffect
        val from = withFrameNanos { it }
        // Not for a plain tap: the ring begins once it can no longer be one.
        while (held < 1f) withFrameNanos { held = (((it - from) / 1e6f - 180) / (HOLD_MS - 180)).coerceIn(0f, 1f) }
    }

    Canvas(modifier) {
        val base = size.minDimension * .24f
        val waiting = state.face == Face.CONNECTING || state.face == Face.RECONNECTING || state.working
        when (state.face) {
            Face.MUTED, Face.HELD, Face.DEAF, Face.LINK_LOST -> drawCircle(Ink.quiet, base, style = Stroke(5.dp.toPx()))
            Face.IDLE, Face.ENDING -> drawCircle(Ink.accent.copy(alpha = .22f), base)
            // An eye that is almost closed: nothing is open, and somebody is there.
            Face.WATCH -> {
                drawCircle(Ink.accent.copy(alpha = if (state.linkLost) .2f else .55f), base, style = Stroke(3.dp.toPx()))
                if (!state.linkLost) drawCircle(Ink.accent.copy(alpha = .8f), base * .22f)
            }
            Face.ERROR -> drawCircle(Ink.quiet.copy(alpha = .5f), base, style = Stroke(3.dp.toPx()))
            else -> {
                val r = base * (1f + .03f * breath + .42f * voice)
                val glow = r * 1.75f
                drawCircle(Brush.radialGradient(listOf(Ink.accent.copy(alpha = .16f + .3f * voice), Ink.accent.copy(alpha = 0f)), center, glow), glow)
                drawCircle(Ink.accent.copy(alpha = if (waiting) .45f + .15f * breath else if (state.face == Face.STANDBY) .55f else .95f), r)
                if (user > 0f) drawCircle(Ink.text.copy(alpha = .35f + .6f * user), base * (1.18f + .55f * user), style = Stroke((2 + 5 * user).dp.toPx()))
            }
        }
        if (held > 0f) {
            val r = base * 1.75f
            drawArc(Ink.text, -90f, 360f * held, false, center - Offset(r, r), Size(2 * r, 2 * r), style = Stroke(8.dp.toPx(), cap = StrokeCap.Round))
        }
    }
}
