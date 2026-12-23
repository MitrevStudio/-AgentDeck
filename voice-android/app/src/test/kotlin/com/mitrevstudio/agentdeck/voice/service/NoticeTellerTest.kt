package com.mitrevstudio.agentdeck.voice.service

import com.mitrevstudio.agentdeck.voice.core.FakeMesh
import com.mitrevstudio.agentdeck.voice.core.FakePhone
import com.mitrevstudio.agentdeck.voice.core.PC
import com.mitrevstudio.agentdeck.voice.core.Phase
import com.mitrevstudio.agentdeck.voice.core.Phrase
import com.mitrevstudio.agentdeck.voice.core.VoiceState
import com.mitrevstudio.agentdeck.voice.core.json
import com.mitrevstudio.agentdeck.voice.link.LinkEvent
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NoticeTellerTest {
    private fun live(status: String) = LinkEvent(PC, "live", json("""[{"agent":"Claude","id":"1","name":"","status":"$status"}]"""))

    private fun told(enabled: Boolean, phase: Phase, later: Boolean = enabled): List<Phrase> {
        val phone = FakePhone()
        runTest {
            val mesh = FakeMesh()
            val on = MutableStateFlow(enabled)
            mesh.answers["sessions.list"] = { json("""{"sessions":[{"agent":"Claude","id":"1","title":"Build"}]}""") }
            mesh.answers["live.list"] = { json("""[{"agent":"Claude","id":"1","name":"","status":"busy"}]""") }
            NoticeTeller(backgroundScope, mesh, MutableStateFlow(VoiceState(phase)), { PC }, { on.value }, on, phone) { testScheduler.currentTime }.start()
            advanceTimeBy(200)
            on.value = later
            advanceTimeBy(200)
            mesh.events.tryEmit(live("idle"))

            advanceTimeBy(20_000)
        }
        return phone.said
    }

    @Test fun `between conversations the answer is told by title`() = assertEquals(listOf(Phrase.Finished("Build")), told(true, Phase.IDLE))
    @Test fun `during one it is not, the assistant does`() = assertEquals(emptyList<Phrase>(), told(true, Phase.LIVE))
    @Test fun `turned on in the middle of a link, the first answer is told`() = assertEquals(listOf(Phrase.Finished("Build")), told(false, Phase.IDLE, later = true))
    @Test fun `turned off, no more`() = assertEquals(emptyList<Phrase>(), told(true, Phase.IDLE, later = false))
    @Test fun `not unless asked for`() = assertEquals(emptyList<Phrase>(), told(false, Phase.IDLE))
}
