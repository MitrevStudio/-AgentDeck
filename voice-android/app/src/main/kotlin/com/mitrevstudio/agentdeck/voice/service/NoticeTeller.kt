package com.mitrevstudio.agentdeck.voice.service

import com.mitrevstudio.agentdeck.voice.core.Cue
import com.mitrevstudio.agentdeck.voice.core.Feedback
import com.mitrevstudio.agentdeck.voice.core.Notices
import com.mitrevstudio.agentdeck.voice.core.Phase
import com.mitrevstudio.agentdeck.voice.core.VoiceState
import com.mitrevstudio.agentdeck.voice.core.array
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.MeshClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray

/**
 * Between conversations: says which session answered, with the phone's own voice, so it costs nothing. During one the
 * assistant tells it. Runs on the conversation's thread ([scope]).
 */
class NoticeTeller(
    private val scope: CoroutineScope,
    private val mesh: MeshClient,
    private val conversation: StateFlow<VoiceState>,
    private val home: () -> String?,
    private val enabled: () -> Boolean,
    /** Whenever [home] or [enabled] may say something else. */
    private val changes: Flow<Any>,
    private val feedback: Feedback,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private val notices = Notices()
    private var linked: String? = null
    private var settle: Job? = null
    private var telling: Job? = null

    fun start() {
        scope.launch {
            // Turned on in the middle of a link: how things stand is asked then, or the first answer would pass for it.
            combine(mesh.nodes, changes) { nodes, _ -> nodes }.collect { nodes ->
                val at = if (enabled()) home() else null
                val up = at?.takeIf { id -> nodes.any { it.id == id && it.online } }
                if (up == linked) return@collect
                linked = up
                notices.reset()
                if (up != null) scope.launch { load(up) }
            }
        }
        scope.launch {
            mesh.events.collect { e ->
                if (e.node != linked) return@collect
                when (e.name) {
                    "data" -> notices.titles(e.data)
                    "live" -> e.data.array()?.let(::take)
                }
            }
        }
    }

    private suspend fun load(node: String) {
        try {
            val titles = mesh.call(node, "sessions.list")
            if (linked == node) notices.titles(titles)
            val live = mesh.call(node, "live.list").array()
            if (linked == node && live != null) take(live)
        } catch (_: LinkException) {
            // The next pushed list does as well; a session is then called by the name in it.
        }
    }

    private fun take(list: JsonArray) {
        tell(notices.live(list, now()))
        if (notices.unsettled && settle?.isActive != true) {
            settle = scope.launch {
                while (notices.unsettled) {
                    delay(Notices.SETTLE_MS / 2)
                    tell(notices.settled(now()))
                }
            }
        }
    }

    private fun tell(news: Notices.News) {
        val phrase = Notices.phrase(news) ?: return
        if (!enabled() || !quiet()) return
        val before = telling
        telling = scope.launch {
            before?.join()
            if (!quiet()) return@launch
            feedback.cue(Cue.ARRIVAL)
            delay(CUE_MS)
            val saying = launch { feedback.say(phrase) }
            // A conversation that starts has the word.
            val started = launch { conversation.first { it.active }; feedback.hush(); saying.cancel() }
            saying.join()
            started.cancel()
        }
    }

    private fun quiet() = conversation.value.phase.let { it == Phase.IDLE || it == Phase.ERROR }

    private companion object { const val CUE_MS = 650L }
}
