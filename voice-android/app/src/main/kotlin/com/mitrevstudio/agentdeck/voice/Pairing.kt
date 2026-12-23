package com.mitrevstudio.agentdeck.voice

import com.mitrevstudio.agentdeck.voice.core.Cue
import com.mitrevstudio.agentdeck.voice.core.Feedback
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import com.mitrevstudio.agentdeck.voice.link.Peer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** A pairing under way. It belongs to the process, not to the screen: a rotated phone neither ends it nor forgets it. */
class Pairing(private val scope: CoroutineScope, private val mesh: MeshClient, private val feedback: Feedback) {
    /** [paired]: the computers it brought, until the screen took them ([taken]). */
    data class State(val busy: Boolean = false, val problem: Int? = null, val paired: List<String> = emptyList())

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    fun start(how: suspend (MeshClient) -> List<Peer>) {
        val before = _state.value
        if (before.busy || !_state.compareAndSet(before, State(busy = true))) return
        scope.launch {
            _state.value = try {
                val new = how(mesh)
                val relays = mesh.nodes.value.filter { it.relayOnly }.map { it.id }
                State(paired = new.map { it.id }.filter { it !in relays }).let { if (it.paired.isEmpty()) State(problem = R.string.pair_failed) else it }
            } catch (e: CancellationException) {
                throw e
            } catch (e: LinkException) {
                State(problem = Texts.ofPairing(e.code))
            } catch (_: Exception) {
                State(problem = R.string.pair_failed)
            }
            feedback.cue(if (_state.value.problem == null) Cue.DONE else Cue.FAILED)
        }
    }

    fun failed(text: Int) { if (!_state.value.busy) { _state.value = State(problem = text); feedback.cue(Cue.FAILED) } }
    fun taken() { if (!_state.value.busy) _state.value = State() }
}
