package com.mitrevstudio.agentdeck.voice

import com.mitrevstudio.agentdeck.voice.core.FakeMesh
import com.mitrevstudio.agentdeck.voice.core.FakePhone
import com.mitrevstudio.agentdeck.voice.link.LinkException
import com.mitrevstudio.agentdeck.voice.link.Peer
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PairingTest {
    private val peer = Peer("pc", "aa", "Demo computer", "desktop")

    @Test fun `one at a time, and the result waits for a screen`() = runTest {
        val p = Pairing(backgroundScope, FakeMesh(), FakePhone())
        var made = 0
        repeat(2) { p.start { made++; delay(500); listOf(peer) } }
        advanceTimeBy(100); assertTrue(p.state.value.busy)
        advanceTimeBy(1_000)
        assertEquals(1, made); assertFalse(p.state.value.busy); assertEquals(listOf("pc"), p.state.value.paired)
        p.taken(); assertEquals(Pairing.State(), p.state.value)
    }
    @Test fun `a failure can be tried again`() = runTest {
        val p = Pairing(backgroundScope, FakeMesh(), FakePhone())
        p.start { throw LinkException("wrongCode", "") }; advanceTimeBy(10)
        assertEquals(R.string.pair_wrong_code, p.state.value.problem); assertFalse(p.state.value.busy)
        p.start { listOf(peer) }; advanceTimeBy(10)
        assertEquals(listOf("pc"), p.state.value.paired)
    }
}
