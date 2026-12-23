package com.mitrevstudio.agentdeck.voice.core

import com.mitrevstudio.agentdeck.voice.link.LinkException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** docs/DESIGN.md 6, the phone's part. The computer's part of a watch is played by [World]. */
@OptIn(ExperimentalCoroutinesApi::class)
class WatchTest {
    private class World(val test: TestScope, scope: CoroutineScope, saved: SavedWatch? = null) {
        val mesh = FakeMesh()
        val phone = FakePhone().also { it.clock = { test.currentTime }; it.watch = saved }

        // ---------- the computer ----------
        var active = true
        var seq = 0
        val pending = ArrayList<String>()
        init {
            mesh.answers["voice.watch"] = { json("""{"active":$active,"awaited":2,"scope":"mine","seq":$seq,"news":[${pending.joinToString()}],"wake":true}""") }
            mesh.answers["voice.watched"] = { pending.clear(); JsonPrimitive(true) }
        }
        fun item(title: String, kind: String = "finished") = """{"kind":"$kind","title":"$title"}"""
        fun news(title: String, kind: String = "finished", wake: Boolean = true, arrives: Boolean = true) {
            pending += item(title, kind)
            seq++
            if (arrives) mesh.watchEvent("""{"watch":"w1","seq":$seq,"type":"news","items":[${item(title, kind)}],"wake":$wake}""")
        }

        val controller = ConversationController(scope, mesh, phone, phone, phone, phone, phone, phone, { test.currentTime })
        val state get() = controller.state.value
        val starts get() = mesh.count("voice.start")
        fun run(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
        private var events = 0
        private var heldBy = ""
        fun event(body: String) {
            val c = "c$starts"
            if (c != heldBy) { heldBy = c; events = 0 }
            mesh.event("""{"conversation":"$c","seq":${++events},$body}""")
        }
        fun live() { run(400); phone.last.connected(); event(""""type":"state","state":"live","muted":false"""); run(300) }
        fun toWatch() {
            controller.tap(); live()
            event(""""type":"state","state":"off","muted":false,"reason":"watch","watch":{"id":"w1","awaited":2,"scope":"mine"}"""); event(""""type":"close"""")
            run(1_000)
            phone.cues.clear()
        }
        fun link(ms: Long) { mesh.online(false); run(ms); mesh.online(true); run(300) }
    }

    private fun world(saved: SavedWatch? = null, body: suspend World.() -> Unit) = runTest {
        val scope = CoroutineScope(coroutineContext + SupervisorJob(coroutineContext.job))
        val w = World(this, scope, saved)
        runCurrent()
        w.body()
        assertEquals(emptyList<String>(), w.phone.trouble)
        scope.cancel()
    }

    @Test fun `silence becomes a watch - everything closed, no words, a sound of its own`() = world {
        controller.tap(); live()
        assertEquals("30", mesh.last("voice.start")["watch"].obj()!!.text("after"))
        event(""""type":"state","state":"off","muted":false,"reason":"watch","watch":{"id":"w1","awaited":2,"scope":"mine"}"""); run(0)
        assertEquals(Phase.WATCH, state.phase); assertEquals(Face.WATCH, state.face)
        assertFalse("silent at once", phone.last.micOn)
        event(""""type":"close""""); run(1_000)
        assertEquals(Phase.WATCH, state.phase)
        assertTrue(phone.open.isEmpty()); assertEquals(1, phone.released)
        assertEquals(Cue.WATCH, phone.cues.last()); assertTrue(phone.said.isEmpty())
        assertEquals("it knows", 0, mesh.count("voice.stop"))
        assertEquals(2, state.awaited)
        assertFalse("a headset's button sends play", state.playing)
        assertEquals(SavedWatch(PC, "w1"), phone.watch)
    }

    @Test fun `news wakes it, with the processor kept on, and the conversation takes it over`() = world {
        toWatch(); run(100_000)
        assertTrue("it may sleep", phone.awakeUntil < test.currentTime)
        news("Build"); run(0)
        assertTrue(phone.awakeUntil > test.currentTime + 30_000)
        assertEquals(Phase.CONNECTING, state.phase)
        live()
        assertEquals("w1", mesh.last("voice.start").text("wake")); assertFalse("brief" in mesh.last("voice.start")); assertFalse("takeover" in mesh.last("voice.start"))
        assertEquals(listOf(Cue.WAKE, Cue.LISTENING), phone.cues)
        assertEquals(Phase.LIVE, state.phase); assertTrue(phone.last.micOn)
        assertTrue("the assistant tells it", phone.said.isEmpty()); assertNull(phone.watch)
        val before = mesh.calls.size
        mesh.watchEvent("""{"watch":"w1","seq":9,"type":"over","reason":"started"}"""); run(500)
        assertEquals("late word of it means nothing", before, mesh.calls.size); assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `a second wake and a tap during the start make one start`() = world {
        toWatch(); news("One"); run(100); news("Two"); controller.start(); run(100)
        live()
        assertEquals(2, starts); assertEquals(2, phone.opened.size)
        assertEquals(Phase.LIVE, state.phase); assertTrue(phone.said.isEmpty())
    }

    @Test fun `a tap and a wake in the same moment, also while the last conversation still closes, make one start`() = world {
        controller.tap(); live()
        event(""""type":"state","state":"off","muted":false,"reason":"watch","watch":{"id":"w1","awaited":1,"scope":"mine"}"""); run(50)
        news("One"); controller.tap(); run(20); news("Two"); run(1_000)
        assertEquals(2, starts); assertEquals("w1", mesh.last("voice.start").text("wake"))
        assertFalse(state.muted)
    }

    @Test fun `a tap goes on from the watch, a hold ends it`() = world {
        toWatch(); controller.tap(); live()
        assertEquals("w1", mesh.last("voice.start").text("wake")); assertEquals(Cue.CONNECTING, phone.cues.first())
        controller.end(); run(1_000)
        assertEquals(Phase.IDLE, state.phase); assertEquals(0, mesh.count("voice.unwatch"))
    }

    @Test fun `hold ends the watch there too, once the link is back if it must be`() = world {
        toWatch(); mesh.online(false); run(100)
        controller.hold(); run(100)
        assertEquals(Phase.IDLE, state.phase); assertEquals(Cue.ENDED, phone.cues.last()); assertNull(phone.watch)
        assertEquals(0, mesh.count("voice.unwatch"))
        mesh.online(true); run(300)
        assertEquals("w1", mesh.last("voice.unwatch").text("watch"))
        news("Build"); run(2_000)
        assertEquals("no wake after it", 1, starts); assertTrue(phone.said.isEmpty())
        link(1_000); assertEquals("told once", 1, mesh.count("voice.unwatch"))
    }

    @Test fun `hold during a woken start ends the watch as well`() = world {
        toWatch(); news("Build"); run(50); controller.hold(); run(2_000)
        assertEquals(Phase.IDLE, state.phase); assertEquals(1, mesh.count("voice.unwatch")); assertTrue(phone.said.isEmpty()); assertTrue(phone.open.isEmpty())
    }

    @Test fun `a wake that cannot start is told here, once, and the watch goes on`() {
        for (code in listOf("voiceNoKey", "voiceFailed", "voiceBusy", "timeout")) world {
            toWatch()
            mesh.answers["voice.start"] = { throw LinkException(code, "") }
            news("Build"); run(5_000)
            assertEquals(code, Phrase.Finished("Build"), phone.said.first()); assertEquals("and why", 2, phone.said.size)
            assertEquals(code, Phase.WATCH, state.phase); assertTrue(phone.open.isEmpty())
            assertEquals("1", mesh.last("voice.watched").text("seq"))
            link(500); controller.check(); run(2_000)
            assertEquals("$code: not again", 1, phone.said.count { it is Phrase.Finished })
            news("Tests", "waiting"); run(5_000)
            assertEquals("$code: and the next one", Phrase.Waiting("Tests"), phone.said.first { it is Phrase.Waiting })
        }
    }

    @Test fun `the news of a start whose sound never came is told here, whatever became of the watch`() = world {
        toWatch(); news("Build"); run(400)
        active = false; pending.clear() // the computer took it for the conversation
        run(30_000)
        assertEquals(Phrase.Finished("Build"), phone.said.first())
        assertEquals("and that nobody watches now", Phrase.Ended(EndReason.WATCH_OVER), phone.said.last())
        assertEquals(Phase.IDLE, state.phase); assertTrue(phone.open.isEmpty())
    }

    @Test fun `a woken conversation that breaks off before it told the news - the phone tells it and watches on`() = world {
        toWatch(); news("Build"); live()
        seq = 2 // the computer kept it, and says so once more
        event(""""type":"state","state":"error","muted":false,"reason":"error","error":"gone away""""); mesh.watchEvent("""{"watch":"w1","seq":2,"type":"news","items":[${item("Build")}],"wake":false}""")
        mesh.answers["voice.watch"] = { json("""{"active":true,"awaited":1,"scope":"mine","seq":2,"news":[${pending.joinToString()}],"wake":false}""") }
        run(5_000)
        assertEquals(1, phone.said.count { it == Phrase.Finished("Build") }); assertEquals(Phase.WATCH, state.phase); assertEquals(SavedWatch(PC, "w1"), phone.watch)
        assertEquals("2", mesh.last("voice.watched").text("seq")); assertEquals(2, starts)
    }

    @Test fun `the same news under a new number after a failed start is told once`() = world {
        toWatch(); news("Build"); run(400)
        event(""""type":"state","state":"error","muted":false,"reason":"error""""); run(5)
        seq = 2; mesh.watchEvent("""{"watch":"w1","seq":2,"type":"news","items":[${item("Build")}],"wake":false}"""); run(5_000)
        assertEquals(1, phone.said.count { it is Phrase.Finished }); assertEquals("2", mesh.last("voice.watched").text("seq")); assertEquals(Phase.WATCH, state.phase)
    }

    @Test fun `it became a watch while the link was away`() = world {
        controller.tap(); live(); mesh.online(false); run(5_000)
        mesh.answers["voice.resume"] = { json("""{"state":{"state":"off","muted":false,"reason":"watch","watch":{"id":"w1","awaited":1,"scope":"mine"},"seq":9},"events":null}""") }
        mesh.online(true); run(1_000)
        assertEquals(Phase.WATCH, state.phase); assertTrue(phone.open.isEmpty()); assertEquals(0, mesh.count("voice.stop"))
    }

    @Test fun `over the limit the phone tells it itself, for nothing`() = world {
        toWatch(); news("Build", wake = false); run(3_000)
        assertEquals(1, starts); assertEquals(listOf<Phrase>(Phrase.Finished("Build")), phone.said)
        assertEquals(1, mesh.count("voice.watched")); assertEquals(Phase.WATCH, state.phase); assertEquals(listOf(Cue.ARRIVAL), phone.cues)
    }

    @Test fun `without the right to the microphone it says which session and to open the app`() = world {
        toWatch(); phone.mayListen = false; news("Build"); run(3_000)
        assertEquals(listOf(Phrase.Finished("Build"), Phrase.Trouble(Problem.OPEN_THE_APP)), phone.said)
        assertEquals(1, starts); assertEquals(Phase.WATCH, state.phase)
    }

    @Test fun `locked and not allowed, it is told and nothing is opened`() = world {
        toWatch(); phone.lockedOut = true; news("Build"); run(3_000)
        assertEquals(Phrase.Finished("Build"), phone.said.first()); assertEquals(1, phone.opened.size)
    }

    @Test fun `during a phone call nothing sounds, after it one wake tells all`() = world {
        toWatch(); phone.busy = true
        news("One"); run(60_000); news("Two"); run(600_000)
        assertEquals(1, starts); assertTrue(phone.cues.isEmpty()); assertTrue(phone.said.isEmpty()); assertEquals(Phase.WATCH, state.phase)
        phone.busy = false; run(1_000); live()
        assertEquals(2, starts); assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `a tap during that phone call does not lose the news`() = world {
        toWatch(); phone.busy = true; phone.free = false
        news("One"); run(5_000); controller.tap(); run(5_000)
        assertEquals(Phase.WATCH, state.phase); assertEquals(1, starts); assertTrue(phone.said.isEmpty())
        phone.busy = false; phone.free = true; run(1_000); live()
        assertEquals(2, starts); assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `a phone that rings while it is being told tells it again`() = world {
        toWatch(); phone.speakMs = 2_000
        news("Build", wake = false); run(1_000); phone.busy = true; run(5_000)
        assertEquals(0, mesh.count("voice.watched"))
        phone.busy = false; run(5_000)
        assertEquals(listOf<Phrase>(Phrase.Finished("Build")), phone.said); assertEquals(1, mesh.count("voice.watched"))
    }

    @Test fun `news the lost link took is asked for with the next one, and what was heard is not told twice`() = world {
        toWatch(); mesh.online(false); run(20_000)
        news("Build", arrives = false)
        assertTrue(phone.cues.isEmpty())
        mesh.online(true); run(100)
        assertEquals("w1", mesh.last("voice.watch").text("watch")); assertEquals(Phase.CONNECTING, state.phase)
        live()
        assertEquals(2, starts); assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `told here while the link goes - the word of it goes first with the next link`() = world {
        toWatch(); phone.speakMs = 3_000; news("Build", wake = false); run(1_000)
        mesh.online(false); run(5_000)
        assertEquals(1, phone.said.size); assertEquals(0, mesh.count("voice.watched"))
        val before = mesh.calls.size
        mesh.online(true); run(5_000)
        assertEquals(listOf("voice.watched", "voice.watch"), mesh.methods().drop(before))
        assertEquals(1, phone.said.size); assertEquals(1, starts)
    }

    @Test fun `a hole in the events is asked about`() = world {
        toWatch(); mesh.watchEvent("""{"watch":"w1","seq":1,"type":"changed","awaited":1}"""); seq = 1; run(100)
        assertEquals(1, state.awaited)
        news("Lost", arrives = false); seq = 3
        val asked = mesh.count("voice.watch")
        mesh.watchEvent("""{"watch":"w1","seq":3,"type":"changed","awaited":0}"""); run(300)
        assertEquals(asked + 1, mesh.count("voice.watch")); assertEquals(Phase.CONNECTING, state.phase)
    }

    @Test fun `a link that stays away is heard once, looked for a while, and so is its return`() = world {
        toWatch(); run(100_000)
        mesh.online(false); run(100); assertTrue("awake to find it", phone.awakeUntil > test.currentTime + 60_000)
        run(30_000); assertTrue("not at once", phone.cues.isEmpty())
        run(40_000); assertEquals(listOf(Cue.LINK_LOST), phone.cues); assertTrue(state.linkLost)
        val tries = mesh.retries; run(3_600_000)
        assertEquals("the battery is not spent on it", tries, mesh.retries); assertTrue(phone.awakeUntil < test.currentTime)
        controller.check(); run(0); assertEquals(tries + 1, mesh.retries); assertTrue(phone.awakeUntil > test.currentTime)
        mesh.online(true); run(300)
        assertEquals(listOf(Cue.LINK_LOST, Cue.WATCH), phone.cues); assertFalse(state.linkLost)
        link(5_000); assertEquals("a short one never", 2, phone.cues.size)
    }

    @Test fun `gone with the computer, that is said`() = world {
        toWatch(); active = false; link(3_000)
        assertEquals(Phase.IDLE, state.phase); assertEquals(listOf<Phrase>(Phrase.Ended(EndReason.WATCH_OVER)), phone.said); assertNull(phone.watch)
    }

    @Test fun `over with news in hand, both are told in turn`() = world {
        toWatch(); phone.busy = true; news("Build"); run(1_000)
        mesh.watchEvent("""{"watch":"w1","seq":2,"type":"over","reason":"timeCap"}"""); run(1_000)
        phone.busy = false; run(3_000)
        assertEquals(listOf(Phrase.Finished("Build"), Phrase.Ended(EndReason.WATCH_OVER)), phone.said); assertEquals(1, starts)
    }

    @Test fun `an unpaired phone watches nothing`() = world {
        toWatch(); mesh.nodes.value = emptyList(); run(1_000)
        assertEquals(Problem.UNPAIRED, state.problem); assertNull(phone.watch)
    }

    @Test fun `the watch is taken up again after the app was ended, without a microphone`() = world(SavedWatch(PC, "w1")) {
        phone.mayListen = false; run(100)
        assertEquals(Phase.WATCH, state.phase); assertEquals(1, mesh.count("voice.watch"))
        news("Build"); run(3_000)
        assertEquals(Phrase.Finished("Build"), phone.said.first()); assertTrue(phone.opened.isEmpty())
    }

    @Test fun `news of a watch nobody knows ends it, once`() = world {
        repeat(3) { news("Build"); run(500) }
        assertEquals(1, mesh.count("voice.unwatch")); assertEquals(0, starts); assertEquals(Phase.IDLE, state.phase)
    }

    @Test fun `another computer to talk to means the end of the watch at this one`() = world {
        toWatch(); phone.home = "other"; controller.tap(); run(200)
        assertEquals(1, mesh.count("voice.unwatch"))
        assertEquals(Phase.CONNECTING, state.phase)
    }

    @Test fun `turned off, and with an old computer, all is as it was`() = world {
        phone.watchAfterS = null; phone.brief = false
        controller.tap(); live()
        for (k in listOf("watch", "wake", "brief")) assertFalse(k in mesh.last("voice.start"))
        event(""""type":"state","state":"off","muted":false,"reason":"idle""""); run(1_000)
        assertEquals(Phase.IDLE, state.phase); assertEquals(0, mesh.count("voice.watch"))
    }

    @Test fun `after a takeover, an end by hand or an error there is no watch`() {
        for (reason in listOf("takeover", "stopped", "idle", "error")) world {
            controller.tap(); live(); event(""""type":"state","state":"off","muted":false,"reason":"$reason""""); run(1_000)
            assertFalse(state.watching)
        }
    }

    @Test fun `pause does nothing on watch and play talks`() = world {
        toWatch(); controller.pause(); run(500); assertEquals(1, starts); assertEquals(Phase.WATCH, state.phase)
        controller.play(); live(); assertEquals(Phase.LIVE, state.phase)
    }

    // ---------- a headset ----------

    @Test fun `the sound of the wake is over before the headset's voice link is asked for, and the first word waits for it`() = world {
        toWatch(); phone.bluetooth = true; phone.settleMs = 1_500
        val at = test.currentTime
        news("Build"); run(3_000)
        assertTrue(phone.acquiredAt - at >= Synth.lengthMs(Cue.WAKE))
        assertTrue("no sound before the link is open", phone.last.answeredAt - phone.acquiredAt >= 1_500)
        phone.last.connected(); event(""""type":"state","state":"live","muted":false"""); run(300)
        assertEquals(Phase.LIVE, state.phase)
    }

    // ---------- a dead way of the sound ----------

    @Test fun `nothing comes any more - the computer is told at once`() = world {
        controller.tap(); live(); phone.cues.clear()
        phone.last.silent(true); run(50)
        assertTrue(state.reconnecting); assertEquals("failed", mesh.last("voice.peer").text("connection")); assertEquals(listOf(Cue.CONNECTING), phone.cues)
        phone.last.disconnected(); run(3_000) // WebRTC's own word, late
        event(""""type":"offer-wanted","request":1"""); run(400); phone.last.connected(); run(300)
        assertFalse(state.reconnecting); assertEquals(2, phone.opened.size); assertTrue(phone.last.micOn)
    }

    @Test fun `it comes again before a new one was asked for`() = world {
        controller.tap(); live()
        phone.last.silent(true); run(20); phone.last.silent(false); run(500)
        assertFalse(state.reconnecting); assertEquals(1, phone.opened.size); assertEquals("connected", mesh.last("voice.peer").text("connection")); assertTrue(phone.last.micOn)
    }
}

class PathWatchTest {
    private val path = PathWatch()
    private var now = 0L
    private var life = 100L
    private var asked = 0L
    private val told = ArrayList<Pair<Long, Boolean>>()
    /** A check goes out twice a second; [comes] says whether anything came. */
    private fun go(ms: Long, checks: Boolean = true, comes: (Long) -> Boolean) {
        val end = now + ms
        while (now < end) {
            now += PathWatch.EVERY_MS
            if (checks && now % 500 == 0L) asked++
            if (comes(now)) life++
            path.sample(now, life, asked)?.let { told += now to it }
        }
    }

    @Test fun `a dead way is known within three seconds`() { go(10_000) { true }; go(5_000) { false }; assertEquals(listOf(12_250L to true), told) }
    @Test fun `gaps of two seconds, over and over, mean nothing`() { go(600_000) { it % 2_250 == 0L }; assertTrue(told.isEmpty()) }
    @Test fun `a weak network that loses a third of everything means nothing`() {
        val dice = java.util.Random(7)
        go(600_000) { dice.nextFloat() > .33f || dice.nextFloat() > .33f } // one answer or one of the sound's packets is enough
        assertTrue(told.toString(), told.isEmpty())
    }
    @Test fun `our own pause is nobody's silence`() { go(2_000) { true }; now += 60_000; go(500) { false }; go(2_000, checks = false) { false }; go(500) { true }; assertTrue(told.isEmpty()) }
    @Test fun `its return is told too`() { go(1_000) { true }; go(4_000) { false }; go(500) { true }; assertEquals(listOf(true, false), told.map { it.second }) }
}
