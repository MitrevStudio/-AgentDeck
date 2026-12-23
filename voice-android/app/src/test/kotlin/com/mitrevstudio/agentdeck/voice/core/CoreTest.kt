package com.mitrevstudio.agentdeck.voice.core

import kotlinx.serialization.json.JsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class RoutingTest {
    private val speaker = AudioDevice(1, DeviceKind.SPEAKER)
    private val earpiece = AudioDevice(2, DeviceKind.EARPIECE)
    private val wired = AudioDevice(3, DeviceKind.WIRED)
    private val headset = AudioDevice(4, DeviceKind.BLUETOOTH_SCO)
    private val modern = AudioDevice(5, DeviceKind.BLE_HEADSET)

    @Test fun `the loudspeaker without a headset, never the earpiece`() = assertEquals(speaker, Routing.choose(listOf(earpiece, speaker)))
    @Test fun `a headset when there is one`() {
        assertEquals(wired, Routing.choose(listOf(speaker, wired, earpiece)))
        assertEquals(headset, Routing.choose(listOf(speaker, headset, wired)))
        assertEquals("one headset with both kinds", modern, Routing.choose(listOf(headset, modern, speaker)))
    }
    @Test fun `the one put on last wins`() {
        assertEquals(wired, Routing.choose(listOf(speaker, headset, wired), newest = 3))
        assertEquals("gone again", headset, Routing.choose(listOf(speaker, headset), newest = 3))
        assertEquals("a loudspeaker is not put on", headset, Routing.choose(listOf(speaker, headset), newest = 1))
    }
    @Test fun `one that does not answer is passed over`() {
        assertEquals(speaker, Routing.choose(listOf(speaker, headset), newest = 4, failed = setOf(4)))
        assertNull(Routing.choose(listOf(headset), failed = setOf(4)))
    }
}

class NoticesTest {
    private fun list(vararg s: String) = json(s.joinToString(",", "[", "]")) as JsonArray
    private fun s(status: String, id: String = "1", more: String = "") = """{"agent":"Claude","id":"$id","name":"name $id","status":"$status"$more}"""
    private fun Notices.ends(at: Long) = settled(at).finished

    @Test fun `what is there at first is no news`() {
        val n = Notices()
        assertTrue(n.live(list(s("waiting"), s("idle", "2")), 0).empty)
        assertTrue(n.settled(10_000).empty)
    }
    @Test fun `a turn that ends is told once, after it stayed ended`() {
        val n = Notices(); n.live(list(s("busy")), 0); n.live(list(s("idle")), 100)
        assertTrue(n.unsettled)
        assertEquals(emptyList<String>(), n.ends(500))
        assertEquals(listOf("name 1"), n.ends(1_400))
        assertEquals(emptyList<String>(), n.ends(9_000))
    }
    @Test fun `one that goes on by itself is no answer`() {
        val n = Notices(); n.live(list(s("busy")), 0); n.live(list(s("idle")), 100); n.live(list(s("busy")), 300)
        assertFalse(n.unsettled)
    }
    @Test fun `a helper at work means the session works`() {
        val n = Notices(); n.live(list(s("busy")), 0)
        n.live(list(s("idle", more = ""","subagents":[{"working":true}]""")), 100)
        assertFalse(n.unsettled)
        n.live(list(s("idle", more = ""","subagents":[{"working":false}]""")), 5_000)
        assertEquals(listOf("name 1"), n.ends(7_000))
    }
    @Test fun `a question is told at once and once`() {
        val n = Notices(); n.live(list(s("busy")), 0)
        val asks = list(s("waiting", more = ""","waitingFor":"permission""""))
        assertEquals(listOf("name 1"), n.live(asks, 10).waiting)
        assertTrue(n.live(asks, 20).empty)
    }
    @Test fun `titles come from the snapshot, and only they are used`() {
        val n = Notices()
        n.titles(json("""{"sessions":[{"agent":"Claude","id":"1","title":" Fix\n the  build ","prompt":"secret words","recap":"more"}]}"""))
        n.live(list(s("busy")), 0); n.live(list(s("idle")), 0)
        assertEquals(listOf("Fix the build"), n.ends(2_000))
    }
    @Test fun `a new link starts over`() {
        val n = Notices(); n.live(list(s("busy")), 0); n.reset()
        assertTrue(n.live(list(s("waiting")), 10).empty)
    }
    @Test fun `terminals without a session are no sessions`() {
        val n = Notices(); n.live(list(), 0)
        assertTrue(n.live(list(s("waiting", more = ""","unlinked":true""")), 10).empty)
    }
    @Test fun `several at once are counted`() {
        assertEquals(Phrase.Several(2, 1), Notices.phrase(Notices.News(listOf("a", "b"), listOf("c"))))
        assertEquals(Phrase.Finished("a"), Notices.phrase(Notices.News(listOf("a"), emptyList())))
        assertNull(Notices.phrase(Notices.News(emptyList(), emptyList())))
    }
}

class AddressTest {
    @Test fun parse() {
        assertEquals(Address("192.0.2.10", 7421), Address.parse(" 192.0.2.10 "))
        assertEquals(Address("relay.example", 8000), Address.parse("relay.example:8000"))
        assertEquals(Address("[2001:db8::1]", 7421), Address.parse("2001:db8::1"))
        assertEquals(Address("[2001:db8::1]", 99), Address.parse("[2001:db8::1]:99"))
        for (bad in listOf("", ":7421", "host:", "host:0", "host:70000", "http://host", "a b", "host:12x")) assertNull(bad, Address.parse(bad))
    }
}

class SynthTest {
    @Test fun `every cue is a sound of its own, short and never clipped`() {
        val all = Cue.entries.associateWith(Synth::render)
        for ((cue, pcm) in all) {
            val peak = pcm.maxOf { kotlin.math.abs(it.toInt()) }
            assertTrue("$cue peak $peak", peak in 1_000..32_000)
            assertTrue("$cue length", pcm.size in 1..Synth.RATE * 7 / 10)
            assertTrue("$cue starts and ends in silence", kotlin.math.abs(pcm.first().toInt()) < 50 && kotlin.math.abs(pcm.last().toInt()) < 50)
        }
        for (a in Cue.entries) for (b in Cue.entries) if (a < b) assertNotEquals("$a and $b", all[a]!!.toList(), all[b]!!.toList())
        assertTrue("the tick is the softest", all.minBy { (_, pcm) -> pcm.maxOf { it.toInt() } }.key == Cue.TICK)
    }
}

class LevelsTest {
    @Test fun `follows the sound, then falls silent`() {
        var now = 0L
        val levels = Levels { now }
        assertEquals(0f, levels.now(), 0f)
        val loud = ByteBuffer.allocateDirect(960).order(ByteOrder.nativeOrder())
        repeat(480) { loud.putShort(if (it % 2 == 0) 8000 else -8000) }
        loud.flip(); loud.order(ByteOrder.BIG_ENDIAN)
        repeat(10) { now += 10; levels.accept(loud, 480) }
        assertEquals(8000 / 32768f, levels.now(), .01f)
        assertEquals("the buffer is left as it was", ByteOrder.BIG_ENDIAN to 0, loud.order() to loud.position())
        now += 500
        assertEquals("stale is silent", 0f, levels.now(), 0f)
        levels.accept(loud, 9_999) // more than there is: ignored
        assertEquals(0f, Levels.visible(.005f), 0f)
        assertTrue(Levels.visible(.1f) in .5f..1f)
    }
}
