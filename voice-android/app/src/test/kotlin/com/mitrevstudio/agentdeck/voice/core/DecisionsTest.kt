package com.mitrevstudio.agentdeck.voice.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

class ArrivalTest {
    private val main = "android.intent.action.MAIN"

    @Test fun `opening the app is not asking to talk`() {
        assertEquals(Arrival.OPENED, Arrival.of(main, launcher = true, fromHistory = false, own = false))
        assertEquals("the notification's body", Arrival.LOOK, Arrival.of(null, launcher = false, fromHistory = false, own = false))
    }
    @Test fun `only what is known starts anything`() {
        for (a in listOf("android.intent.action.VIEW", "android.intent.action.SEND", main, "", "x")) assertEquals(a, Arrival.LOOK, Arrival.of(a, launcher = false, fromHistory = false, own = true))
        for (a in listOf(Arrival.TALK_ACTION, "android.intent.action.ASSIST", "android.intent.action.VOICE_COMMAND")) {
            assertEquals(a, Arrival.TALK, Arrival.of(a, launcher = false, fromHistory = false, own = true))
            assertEquals("another app starts at most, and unmutes nothing", Arrival.START, Arrival.of(a, launcher = false, fromHistory = false, own = false))
            assertEquals("not again from the recent apps", Arrival.LOOK, Arrival.of(a, launcher = false, fromHistory = true, own = true))
        }
        assertEquals(Arrival.START, Arrival.of(Arrival.START_ACTION, launcher = false, fromHistory = false, own = true))
    }
}

class PressTest {
    @Test fun `what the system took is no press`() {
        assertEquals(Press.NOTHING, Press.of(long = false, cancelled = true))
        assertEquals(Press.NOTHING, Press.of(long = true, cancelled = true))
        assertEquals(Press.TAP, Press.of(long = false, cancelled = false))
        assertEquals(Press.HOLD, Press.of(long = true, cancelled = false))
    }
    @Test fun `the edges belong to the system`() {
        fun at(x: Float, y: Float) = Press.atEdge(x, y, 1000, 2000, 80, 60, 80, 120)
        assertTrue(at(10f, 900f)); assertTrue(at(990f, 900f)); assertTrue(at(500f, 1950f)); assertTrue(at(500f, 5f))
        assertFalse(at(500f, 900f)); assertFalse(at(80f, 60f))
    }
}

class SilenceWatchTest {
    private var now = 0L
    private var silenced = false
    private val told = ArrayList<Boolean>()
    private val watch = SilenceWatch({ now }, { silenced }) { told += it }
    private val zeros = ByteBuffer.allocate(320)
    private val room = ByteBuffer.allocate(320).apply { put(200, 1) }
    private fun feed(data: ByteBuffer, ms: Int) = repeat(ms / 10) { now += 10; watch.accept(data) }

    @Test fun `nothing at all from the start is told after three seconds`() {
        watch.open(true); feed(zeros, 2_900); assertTrue(told.isEmpty())
        feed(zeros, 5_000); assertEquals(listOf(true), told)
        feed(room, 10); assertEquals(listOf(true, false), told)
    }
    @Test fun `a quiet room is no broken microphone`() { watch.open(true); feed(room, 60_000); assertTrue(told.isEmpty()) }
    @Test fun `a pause made silent by noise suppression is not told, unless the system says so`() {
        watch.open(true); feed(room, 1_000); feed(zeros, 120_000); assertTrue(told.isEmpty())
        silenced = true; feed(zeros, 1_100); assertEquals(listOf(true), told)
    }
    @Test fun `muted it does not matter`() {
        watch.open(false); feed(zeros, 60_000); watch.open(true); feed(zeros, 1_000); assertTrue(told.isEmpty())
    }
}

class RouteWatchTest {
    private val headset = AudioDevice(7, DeviceKind.BLUETOOTH_SCO)
    private val speaker = AudioDevice(1, DeviceKind.SPEAKER)

    @Test fun `a headset is waited for, a loudspeaker is not`() {
        val w = RouteWatch()
        assertTrue(w.choose(headset)); assertFalse(w.settled)
        assertNull("the old one still has it", w.now(1)); assertEquals(headset, w.late())
        assertFalse(w.choose(speaker)); assertTrue(w.settled); assertNull(w.late())
    }
    @Test fun `one that came is not late, and is missed once when it goes`() {
        val w = RouteWatch(); w.choose(headset)
        assertNull(w.now(7)); assertTrue(w.settled); assertNull(w.late())
        assertEquals(headset, w.now(1)); assertNull(w.now(null))
    }
    @Test fun `after the end nothing is missed`() {
        val w = RouteWatch(); w.choose(headset); w.now(7); w.choose(null)
        assertNull(w.now(null)); assertNull(w.late())
    }
}
