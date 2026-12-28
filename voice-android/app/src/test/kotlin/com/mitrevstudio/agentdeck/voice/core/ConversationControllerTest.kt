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
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ConversationControllerTest {
    private class World(val test: TestScope, scope: CoroutineScope) {
        val mesh = FakeMesh()
        val phone = FakePhone()
        val log = ArrayList<String>()
        val controller = ConversationController(scope, mesh, phone, phone, phone, phone, phone, phone.also { it.clock = { test.currentTime } }, { test.currentTime }, { log += it })
        val state get() = controller.state.value
        private var seq = 0

        fun run(ms: Long) { test.advanceTimeBy(ms); test.runCurrent() }
        fun event(body: String, conversation: String = "c1", n: Int = ++seq) = mesh.event("""{"conversation":"$conversation","seq":$n,$body}""")
        fun connect() {
            controller.tap()
            run(400)
            phone.last.connected()
            event(""""type":"state","state":"standby","muted":false""")
            run(200)
        }
    }

    private fun world(body: suspend World.() -> Unit) = runTest {
        val scope = CoroutineScope(coroutineContext + SupervisorJob(coroutineContext.job))
        val w = World(this, scope)
        runCurrent()
        w.body()
        // Whatever a test did: nobody had the microphone twice.
        assertEquals(emptyList<String>(), w.phone.trouble)
        scope.cancel()
    }

    @Test fun `a tap leads to a conversation in one round trip`() = world {
        connect()
        assertEquals(Phase.STANDBY, state.phase)
        assertEquals(listOf(Cue.CONNECTING, Cue.LISTENING), phone.cues)
        assertEquals(listOf("voice.start"), mesh.methods().take(1))
        val start = mesh.last("voice.start")
        assertEquals("offer 1", start.text("sdp"))
        assertEquals("bg", start.text("locale"))
        assertEquals("speaker", start.text("output"))
        assertFalse("takeover" in start)
        assertEquals("answer", phone.last.remote)
        assertTrue(phone.last.micOn)
    }

    @Test fun `a locked phone says so, and says when it is unlocked`() = world {
        phone.locked = true
        connect()
        assertEquals(true, mesh.last("voice.start").flag("locked"))
        assertFalse("locked" in mesh.last("voice.peer"))
        controller.unlocked(); run(10)
        assertFalse("still locked", "locked" in mesh.last("voice.peer"))
        phone.locked = false
        controller.unlocked(); run(10)
        assertEquals(false, mesh.last("voice.peer").flag("locked"))
    }

    /** What Android says of an unlock came too early, or not at all: the phone sees it by itself, and says it once. */
    @Test fun `an unlock nobody told of reaches the computer`() = world {
        phone.locked = true
        connect()
        controller.unlocked(); run(5_000) // while it still counts as locked
        assertFalse("locked" in mesh.last("voice.peer"))
        phone.locked = false
        run(1_100)
        assertEquals(false, mesh.last("voice.peer").flag("locked"))
        val said = mesh.methods().count { it == "voice.peer" }
        run(10_000)
        assertEquals(said, mesh.methods().count { it == "voice.peer" })
    }

    /** A poor link swallows the report, more often than one sync tries: it is made until the computer has it. */
    @Test fun `an unlock is told until the computer has taken it`() = world {
        phone.locked = true
        connect()
        var taken = 0
        var poor = true
        mesh.answers["voice.peer"] = { p -> if (poor) throw LinkException("timeout", "no answer"); if (p.flag("locked") == false) taken++; JsonPrimitive(true) }
        phone.locked = false
        run(30_000)
        assertEquals(0, taken)
        poor = false
        run(5_000)
        assertEquals("once, and then no more", 1, taken)
    }

    @Test fun `an unlocked phone says nothing of a lock`() = world {
        connect()
        phone.locked = true
        controller.unlocked(); run(10)
        assertFalse("locked" in mesh.last("voice.start")); assertFalse("locked" in mesh.last("voice.peer"))
    }

    @Test fun `the first standby is readiness and a later one is a sound`() = world {
        connect()
        event(""""type":"state","state":"live","muted":false"""); run(10)
        assertEquals(Face.LISTENING, state.face)
        event(""""type":"state","state":"standby","muted":false"""); run(10)
        assertEquals(Cue.STANDBY, phone.cues.last())
    }

    @Test fun `ending closes everything and gives the microphone back`() = world {
        connect()
        controller.end(); run(0)
        assertFalse("silent at once", phone.last.micOn)
        run(500)
        assertEquals(Phase.IDLE, state.phase)
        assertEquals("c1", mesh.last("voice.stop").text("conversation"))
        assertTrue(phone.last.closed)
        assertTrue(phone.open.isEmpty())
        assertEquals(1, phone.released)
        assertEquals(Cue.ENDED, phone.cues.last())
        assertTrue("the user knows why", phone.said.isEmpty())
    }

    @Test fun `ending while the start is on its way stops what it made`() = world {
        mesh.answers["voice.start"] = { delay(2_000); json("""{"conversation":"late","sdp":"x"}""") }
        controller.tap(); run(500)
        assertEquals(1, mesh.count("voice.start"))
        controller.end(); run(500)
        assertEquals(Phase.IDLE, state.phase)
        assertEquals("whatever comes of it", "", mesh.last("voice.stop").text("conversation"))
        run(3_000)
        assertEquals("late", mesh.last("voice.stop").text("conversation"))
        assertEquals(Phase.IDLE, state.phase)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `ending at any moment of the start leaves nothing open`() {
        for (at in 0L..500L step 10) world {
            controller.tap(); run(at)
            controller.end(); run(5_000)
            assertEquals("ended at $at", Phase.IDLE, state.phase)
            assertTrue("ended at $at", phone.open.isEmpty())
            assertTrue("ended at $at", phone.open.isEmpty())
            assertEquals("ended at $at", mesh.count("voice.start") > 0, mesh.count("voice.stop") > 0)
            assertTrue(mesh.methods().indexOf("voice.start") <= mesh.methods().indexOf("voice.stop"))
        }
    }

    @Test fun `start, stop, start makes one new conversation after the end of the old`() = world {
        connect()
        controller.end(); controller.tap(); run(10)
        assertEquals("the old one is still closing", 1, phone.opened.size)
        run(600)
        assertEquals(2, phone.opened.size)
        assertEquals(1, phone.open.size)
        assertTrue(mesh.methods().indexOf("voice.stop") < mesh.methods().lastIndexOf("voice.start"))
        phone.last.connected(); event(""""type":"state","state":"live"""", "c2", 1); run(100)
        assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `start, stop, start, stop ends idle`() = world {
        controller.tap(); run(30); controller.end(); controller.tap(); controller.end(); run(5_000)
        assertEquals(Phase.IDLE, state.phase)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `late callbacks of an ended call change nothing`() = world {
        connect()
        val old = phone.last
        controller.end(); run(500)
        old.connected(); old.failed(); old.listener.onFault(AudioFault.MICROPHONE)
        event(""""type":"state","state":"live""""); event(""""type":"offer-wanted","request":1"""); run(5_000)
        assertEquals(Phase.IDLE, state.phase)
        assertEquals(1, phone.opened.size)
    }

    @Test fun `what stands in the way of a start is said, and nothing is opened`() = world {
        fun refused(problem: Problem) {
            controller.tap(); run(100)
            assertEquals(Phase.ERROR, state.phase)
            assertEquals(problem, state.problem)
            assertEquals(Phrase.Trouble(problem), phone.said.last())
            assertEquals(Cue.FAILED, phone.cues.last())
        }
        phone.home = null; refused(Problem.NOT_PAIRED); phone.home = PC
        phone.microphoneAllowed = false; refused(Problem.NO_MICROPHONE_PERMISSION); phone.microphoneAllowed = true
        phone.networkUp = false; refused(Problem.NO_NETWORK); phone.networkUp = true
        phone.free = false; controller.tap(); run(1_000); assertEquals(Problem.PHONE_CALL, state.problem)
        assertTrue("the microphone was never opened", phone.opened.none { it.recording }); assertTrue(phone.open.isEmpty())
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `a computer that is off is waited for, then reported`() = world {
        mesh.online(false); run(0)
        controller.tap(); run(10_000)
        assertEquals(Phase.CONNECTING, state.phase)
        assertTrue("waiting is heard", Cue.TICK in phone.cues)
        run(10_000)
        assertEquals(Problem.COMPUTER_OFFLINE, state.problem)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `a computer that comes back during the start is used`() = world {
        mesh.online(false); run(0)
        controller.tap(); run(3_000)
        mesh.online(true); run(200)
        assertEquals(1, mesh.count("voice.start"))
    }

    @Test fun `the errors of the contract are told apart`() = world {
        for ((code, problem) in mapOf(
            "voiceUnavailable" to Problem.UNAVAILABLE, "voiceNoKey" to Problem.NO_KEY, "voiceBusy" to Problem.BUSY,
            "unknownMethod" to Problem.OUTDATED, "timeout" to Problem.COMPUTER_OFFLINE,
        )) {
            mesh.answers["voice.start"] = { throw LinkException(code, "words") }
            controller.end(); run(100); controller.start(); run(1_000)
            assertEquals(code, problem, state.problem)
            assertEquals("", state.detail)
        }
        mesh.answers["voice.start"] = { throw LinkException("voiceFailed", "HTTP 500") }
        controller.end(); run(100); controller.start(); run(1_000)
        assertEquals(Phrase.Trouble(Problem.FAILED), phone.said.last())
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `busy elsewhere, only the next tap takes over`() = world {
        val answer = mesh.answers.getValue("voice.start")
        mesh.answers["voice.start"] = { if (it.flag("takeover") == true) answer(it) else throw LinkException("voiceBusy", "") }
        controller.tap(); run(1_000)
        assertTrue(state.canTakeOver)
        controller.start(); run(1_000)
        assertTrue("another way of starting only asks", state.canTakeOver)
        controller.tap(); run(1_000)
        assertEquals(true, mesh.last("voice.start").flag("takeover"))
        assertEquals(Phase.CONNECTING, state.phase)
    }

    @Test fun `a start that got no answer is stopped without a name, before the next one`() = world {
        mesh.answers["voice.start"] = { delay(1_000); mesh.online(false); throw LinkException("closed", "") }
        controller.tap(); run(2_000)
        assertEquals(Problem.COMPUTER_OFFLINE, state.problem)
        mesh.answers["voice.start"] = { json("""{"conversation":"c1","sdp":"x"}""") }
        controller.tap(); run(200); mesh.online(true); run(1_000)
        assertEquals(listOf("voice.start", "voice.stop", "voice.start"), mesh.methods().filter { it == "voice.start" || it == "voice.stop" })
        assertFalse("conversation" in mesh.last("voice.stop"))
    }

    @Test fun `the computer hears of the connection as soon as the answer is applied`() = world {
        controller.tap(); run(400)
        assertEquals("new", mesh.last("voice.peer").text("ice"))
        assertFalse("request" in mesh.last("voice.peer"))
    }

    @Test fun `an offer the link lost is sent again as it was`() = world {
        connect(); run(200)
        mesh.answers["voice.resume"] = { json("""{"state":{"state":"connecting","muted":false,"seq":2,"offerWanted":{"request":7,"muted":false}},"events":[]}""") }
        event(""""type":"offer-wanted","request":7,"muted":false"""); run(155)
        mesh.online(false); run(3_000); mesh.online(true); run(3_000)
        val offers = mesh.calls.filter { it.first == "voice.offer" }.map { it.second }
        assertTrue(offers.size > 1)
        assertEquals("the same one", 1, offers.toSet().size)
        assertEquals("one new connection", 2, phone.opened.size)
        assertEquals("answer again", phone.last.remote)
        assertEquals("7", mesh.last("voice.peer").text("request"))
    }

    @Test fun `a connection closed for the computer is not reported to it`() = world {
        connect(); run(200)
        val before = mesh.count("voice.peer")
        event(""""type":"close""""); run(0); phone.last.failed(); controller.tap(); run(1_000)
        assertEquals(before, mesh.count("voice.peer"))
        assertTrue("not the end", state.active)
    }

    @Test fun `another way to the computer is a new link`() = world {
        connect()
        mesh.nodes.value = listOf(mesh.node(true).copy(via = "relay", direct = false)); run(200)
        assertEquals(1, mesh.count("voice.resume"))
        assertFalse(Cue.LINK_LOST in phone.cues)
    }

    @Test fun `why it ended is told`() {
        for ((reason, phrase) in mapOf(
            "takeover" to Phrase.Ended(EndReason.MOVED), "window" to Phrase.Ended(EndReason.FROM_COMPUTER), "quit" to Phrase.Ended(EndReason.QUIT),
            "sleep" to Phrase.Ended(EndReason.SLEEP), "timeCap" to Phrase.Ended(EndReason.TIME_CAP),
            "unpaired" to Phrase.Trouble(Problem.UNPAIRED), "linkLost" to Phrase.Trouble(Problem.LINK_TIMEOUT),
        )) world {
            connect(); event(""""type":"state","state":"off","muted":false,"reason":"$reason""""); run(500)
            assertEquals(listOf(phrase), phone.said)
        }
    }

    @Test fun `an audio connection that never comes ends the session`() = world {
        controller.tap(); run(400)
        event(""""type":"state","state":"live""""); run(25_000)
        assertEquals(Problem.AUDIO_FAILED, state.problem)
        assertEquals(1, mesh.count("voice.stop"))
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `no offer, no session`() = world {
        phone.offerFails = true
        controller.tap(); run(1_000)
        assertEquals(Problem.AUDIO_FAILED, state.problem)
        assertEquals(0, mesh.count("voice.start"))
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `a microphone that breaks ends the conversation and says so`() = world {
        connect()
        phone.last.listener.onFault(AudioFault.MICROPHONE); run(500)
        assertEquals(Problem.MICROPHONE_FAILED, state.problem)
        assertEquals(1, mesh.count("voice.stop"))
    }

    @Test fun `mute is silent here first and then told`() = world {
        connect()
        controller.tap(); run(0)
        assertFalse(phone.last.micOn)
        assertEquals(Face.MUTED, state.face)
        assertEquals(Cue.MUTED, phone.cues.last())
        run(200)
        assertEquals(true, mesh.last("voice.mute").flag("on"))
        assertEquals(true, mesh.last("voice.peer").flag("muted"))
        controller.tap(); run(200)
        assertTrue(phone.last.micOn)
        assertEquals(false, mesh.last("voice.mute").flag("on"))
    }

    @Test fun `quick taps end where the finger did, and an echo does not undo them`() = world {
        connect()
        mesh.answers["voice.mute"] = { p -> event(""""type":"mute","on":${p.flag("on")}"""); json("true") }
        controller.tap(); run(5); controller.tap(); run(5); controller.tap()
        run(1_000)
        assertTrue(state.muted)
        assertFalse(phone.last.micOn)
        assertEquals(true, mesh.last("voice.mute").flag("on"))
    }

    @Test fun `muted while connecting stays muted`() = world {
        controller.tap(); run(20); controller.tap(); run(400)
        assertFalse(phone.last.micOn)
        assertEquals(true, mesh.last("voice.start").flag("muted"))
        phone.last.connected(); event(""""type":"state","state":"standby","muted":true"""); run(100)
        assertEquals(Face.MUTED, state.face)
        assertEquals(Cue.MUTED, phone.cues.last())
    }

    @Test fun `muted after the offer was sent is told once the conversation has a name`() = world {
        mesh.answers["voice.start"] = { delay(500); json("""{"conversation":"c1","sdp":"x"}""") }
        controller.tap(); run(300)
        assertEquals(false, mesh.last("voice.start").flag("muted"))
        controller.tap(); run(1_000)
        assertEquals(true, mesh.last("voice.mute").flag("on"))
        assertFalse(phone.last.micOn)
    }

    @Test fun `the computer mutes, unmutes and ducks`() = world {
        connect(); run(200)
        event(""""type":"mute","on":true"""); run(10)
        assertFalse(phone.last.micOn); assertTrue(state.muted)
        event(""""type":"mute","on":false"""); event(""""type":"duck","on":true"""); run(200)
        assertTrue(phone.last.micOn); assertFalse(phone.last.playing)
        event(""""type":"duck","on":false"""); run(10)
        assertTrue(phone.last.playing)
    }

    @Test fun `a phone call holds the conversation both ways and gives it back as it was`() = world {
        connect()
        controller.audioFocus(false); run(200)
        assertEquals(Face.HELD, state.face)
        assertFalse(phone.last.micOn); assertFalse(phone.last.playing)
        assertEquals(true, mesh.last("voice.mute").flag("on"))
        event(""""type":"mute","on":false"""); run(10)
        assertFalse("nobody opens the microphone during a phone call", phone.last.micOn)
        controller.audioFocus(true); run(200)
        assertTrue(phone.last.micOn); assertTrue(phone.last.playing)
        assertFalse(state.muted)
        assertEquals(false, mesh.last("voice.mute").flag("on"))
    }

    @Test fun `a new connection asked for by the computer replaces the old one`() = world {
        connect()
        val old = phone.last
        event(""""type":"offer-wanted","request":"r7""""); run(400)
        assertTrue(old.closed)
        assertEquals("r7", mesh.last("voice.offer").text("request"))
        assertEquals("offer 2", mesh.last("voice.offer").text("sdp"))
        assertEquals("answer again", phone.last.remote)
        assertTrue(state.reconnecting)
        old.failed(); run(10) // of the past
        phone.last.connected(); run(100)
        assertFalse(state.reconnecting)
        assertEquals(Cue.LISTENING, phone.cues.last())
        assertEquals(1, phone.open.size)
    }

    @Test fun `a muted conversation is reconnected muted`() = world {
        connect(); controller.tap(); run(200)
        event(""""type":"offer-wanted","request":1"""); run(400)
        assertFalse(phone.last.micOn)
    }

    @Test fun `ending in the middle of a reconnect waits for both connections`() {
        for (at in 0L..300L step 10) world {
            connect()
            event(""""type":"offer-wanted","request":1"""); run(at)
            controller.end(); run(5_000)
            assertEquals(Phase.IDLE, state.phase)
            assertTrue(phone.open.isEmpty())
        }
    }

    @Test fun `of two requests for a connection the last one counts`() = world {
        connect()
        event(""""type":"offer-wanted","request":1"""); run(120)
        event(""""type":"offer-wanted","request":2"""); run(1_000)
        assertEquals("2", mesh.last("voice.offer").text("request"))
        assertEquals(1, phone.open.size)
    }

    @Test fun `lost audio is reported, and given up only after a while`() = world {
        connect()
        phone.last.disconnected(); run(1_000)
        assertFalse("it often comes back", state.reconnecting)
        run(1_000)
        assertTrue(state.reconnecting)
        assertEquals("failed", mesh.last("voice.peer").text("ice"))
        run(50_000)
        assertEquals(Problem.AUDIO_FAILED, state.problem)
        assertEquals(1, mesh.count("voice.stop"))
    }

    @Test fun `audio that comes back by itself needs no one`() = world {
        connect()
        phone.last.disconnected(); run(1_200); phone.last.connected(); run(60_000)
        assertTrue(state.active)
        assertEquals(1, phone.opened.size)
    }

    @Test fun `after a network change a dead path is not waited for as long`() = world {
        connect()
        phone.last.disconnected(); controller.networkChanged(); run(4_500)
        assertTrue(state.reconnecting)
    }

    @Test fun `a short loss of the link is not even heard, and what was missed is asked for`() = world {
        connect()
        mesh.online(false); run(1_000)
        mesh.answers["voice.resume"] = { json("""{"state":"live","events":[{"conversation":"c1","seq":2,"type":"cue","cue":"arrival"},{"conversation":"c1","seq":3,"type":"state","state":"live"}]}""") }
        mesh.online(true); run(200)
        assertEquals("1", mesh.last("voice.resume").number("seq").toString())
        assertFalse(Cue.LINK_LOST in phone.cues)
        assertEquals(1, phone.cues.count { it == Cue.ARRIVAL })
        assertEquals(Phase.LIVE, state.phase)
        event(""""type":"cue","cue":"arrival"""", n = 3); event(""""type":"cue","cue":"arrival"""", n = 4); run(10)
        assertEquals("each event once", 2, phone.cues.count { it == Cue.ARRIVAL })
    }

    @Test fun `a longer loss is heard, the audio goes on, and the state is told anew`() = world {
        connect()
        mesh.online(false); run(3_000)
        assertEquals(Face.LINK_LOST, state.face)
        assertEquals(Cue.LINK_LOST, phone.cues.last())
        assertTrue(phone.last.micOn)
        controller.tap(); run(10) // muted while nobody could be told
        mesh.answers["voice.resume"] = { json("""{"state":{"state":"standby","muted":false},"events":null}""") }
        mesh.online(true); run(300)
        assertFalse(state.linkLost)
        assertTrue("the phone's word counts", state.muted)
        assertEquals(true, mesh.last("voice.mute").flag("on"))
        event(""""type":"cue","cue":"arrival"""", n = 90); run(10)
        assertEquals("whatever the number is now", Cue.ARRIVAL, phone.cues.last())
    }

    @Test fun `a link lost for good ends it here, aloud, and the stop is sent when it is back`() = world {
        connect()
        mesh.online(false); run(44_000)
        assertTrue(state.active)
        run(2_000)
        assertEquals(Problem.LINK_TIMEOUT, state.problem)
        assertEquals(Phrase.Trouble(Problem.LINK_TIMEOUT), phone.said.last())
        assertTrue(phone.open.isEmpty())
        assertEquals(0, mesh.count("voice.stop"))
        mesh.online(true); run(100)
        assertEquals("c1", mesh.last("voice.stop").text("conversation"))
        mesh.online(false); run(10); mesh.online(true); run(100)
        assertEquals("once", 1, mesh.count("voice.stop"))
    }

    @Test fun `while a conversation waits for its link, the next try is never far away`() = world {
        connect()
        mesh.answers["voice.resume"] = { json("""{"state":"live","events":[]}""") }
        mesh.online(false); run(100)
        repeat(8) { val before = mesh.retries; run(5_000); assertTrue("a try in every 5 s", mesh.retries > before) }
        mesh.online(true); run(500)
        val after = mesh.retries
        run(20_000)
        assertEquals("none once it is back", after, mesh.retries)
    }

    @Test fun `resumed too late, it is over`() = world {
        connect()
        mesh.answers["voice.resume"] = { throw LinkException("voiceGone", "") }
        mesh.online(false); run(5_000); mesh.online(true); run(500)
        assertEquals(Problem.ENDED_THERE, state.problem)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `a link that comes and goes gets the whole time each time`() = world {
        connect()
        mesh.answers["voice.resume"] = { json("""{"state":"live","events":[]}""") }
        repeat(3) { mesh.online(false); run(30_000); mesh.online(true); run(500); assertTrue(state.active) }
    }

    @Test fun `a hole in the events is filled in order`() = world {
        connect()
        mesh.answers["voice.resume"] = { json("""{"state":"live","events":[{"conversation":"c1","seq":2,"type":"cue","cue":"confirm"},{"conversation":"c1","seq":3,"type":"cue","cue":"failed"}]}""") }
        event(""""type":"cue","cue":"failed"""", n = 3); run(10)
        assertFalse(state.confirming)
        assertFalse(Cue.FAILED in phone.cues)
        run(200)
        assertEquals(listOf(Cue.CONFIRM, Cue.FAILED), phone.cues.takeLast(2))
    }

    @Test fun `the computer ends it`() = world {
        connect()
        event(""""type":"close""""); event(""""type":"state","state":"off","reason":"idle""""); run(500)
        assertEquals(Phase.IDLE, state.phase)
        assertEquals(Phrase.Ended(EndReason.IDLE), phone.said.last())
        assertTrue(phone.open.isEmpty())
        assertEquals("it knows", 0, mesh.count("voice.stop"))
    }

    @Test fun `an error there is told with its words`() = world {
        connect()
        event(""""type":"state","state":"error","error":"OpenAI says no","errorCode":"rejected""""); run(500)
        assertEquals("OpenAI says no", state.detail)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `unpaired there, it ends at once`() = world {
        connect()
        mesh.nodes.value = emptyList(); run(500)
        assertEquals(Problem.UNPAIRED, state.problem)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `events of a conversation nobody holds stop it, once`() = world {
        event(""""type":"state","state":"live"""", "ghost"); event(""""type":"cue","cue":"working"""", "ghost"); run(500)
        assertEquals(1, mesh.count("voice.stop"))
        assertEquals("ghost", mesh.last("voice.stop").text("conversation"))
        assertEquals(Phase.IDLE, state.phase)
    }

    @Test fun `events that overtake the answer to the start are kept`() = world {
        mesh.answers["voice.start"] = { event(""""type":"state","state":"live","muted":false"""); delay(50); json("""{"conversation":"c1","sdp":"x"}""") }
        controller.tap(); run(500)
        phone.last.connected(); run(10)
        assertEquals(Phase.LIVE, state.phase)
    }

    @Test fun `work is heard only when it takes long, and its end only then`() = world {
        connect(); phone.cues.clear()
        event(""""type":"cue","cue":"working""""); run(800); event(""""type":"cue","cue":"done""""); run(5_000)
        assertEquals(emptyList<Cue>(), phone.cues)
        event(""""type":"cue","cue":"working""""); run(1_300)
        assertEquals(listOf(Cue.TICK), phone.cues)
        assertTrue(state.working)
        run(4_000); event(""""type":"cue","cue":"done""""); run(10_000)
        assertEquals(listOf(Cue.TICK, Cue.TICK, Cue.TICK, Cue.DONE), phone.cues)
        assertFalse(state.working)
    }

    @Test fun `ticking does not go on for ever when the end is lost`() = world {
        connect(); phone.cues.clear()
        event(""""type":"cue","cue":"working""""); run(50_000)
        event(""""type":"activity","kind":"tool""""); run(50_000)
        assertTrue("news of any kind keeps it going", state.working)
        run(20_000)
        assertFalse(state.working)
        assertEquals(Cue.STANDBY, phone.cues.last())
        val told = phone.cues.size
        run(60_000)
        assertEquals("quiet from then on", told, phone.cues.size)
        assertTrue(state.active)
        event(""""type":"cue","cue":"done""""); run(10)
        assertEquals("a late end is still told", Cue.DONE, phone.cues.last())
        event(""""type":"cue","cue":"working""""); run(2_000)
        assertEquals("and new work ticks", Cue.TICK, phone.cues.last())
    }

    @Test fun `unpaired - told once, though the computer also vanishes`() = world {
        connect()
        event(""""type":"state","state":"off","muted":false,"reason":"unpaired""""); event(""""type":"close"""")
        run(5); mesh.nodes.value = emptyList(); run(2_000)
        assertEquals(listOf<Phrase>(Phrase.Trouble(Problem.UNPAIRED)), phone.said)
        assertTrue(phone.open.isEmpty())
    }

    @Test fun `a yes to quitting leaves the sound on for the goodbye`() = world {
        connect()
        event(""""type":"cue","cue":"confirm""""); run(1_000)
        event(""""type":"cue","cue":"done""""); run(8_000)
        assertTrue(state.active); assertEquals(1, phone.open.size)
        event(""""type":"state","state":"off","muted":false,"reason":"quit""""); run(1_000)
        assertEquals(listOf<Phrase>(Phrase.Ended(EndReason.QUIT)), phone.said)
    }

    @Test fun `a question stays until it is answered`() = world {
        connect()
        event(""""type":"cue","cue":"confirm""""); run(10)
        assertTrue(state.confirming)
        event(""""type":"cue","cue":"working""""); run(10)
        assertFalse(state.confirming)
    }

    @Test fun `nothing private reaches the log`() = world {
        connect(); controller.tap(); run(100); mesh.online(false); run(50_000)
        val all = log.joinToString()
        for (secret in listOf("c1", "offer 1", PC, "answer again")) assertFalse("$secret in $all", Regex("\\b${Regex.escape(secret)}\\b").containsMatchIn(all))
    }

    // ---------- found by the review ----------

    @Test fun `another app that takes the sound is heard`() = world {
        connect(); phone.cues.clear()
        controller.audioFocus(false); run(100)
        assertEquals(1, phone.cues.size)
    }

    @Test fun `after a network change a disconnect is heard at once`() = world {
        connect(); phone.cues.clear()
        controller.networkChanged(); run(3_000)
        phone.last.disconnected(); run(100)
        assertEquals(listOf(Cue.CONNECTING), phone.cues)
        run(4_000)
        assertEquals("the computer is told soon", "failed", mesh.last("voice.peer").text("ice"))
    }

    @Test fun `ticking goes on after a short drop of the link`() = world {
        connect(); phone.cues.clear()
        event(""""type":"cue","cue":"working""""); run(5_000)
        mesh.answers["voice.resume"] = { json("""{"state":{"state":"live","muted":false,"seq":2},"events":[]}""") }
        mesh.online(false); run(500); phone.cues.clear(); mesh.online(true); run(5_000)
        assertTrue(Cue.TICK in phone.cues); assertTrue(state.working)
        event(""""type":"cue","cue":"done""""); run(100)
        assertEquals(Cue.DONE, phone.cues.last())
    }

    @Test fun `work that ended while the link was down does not tick again`() = world {
        connect()
        event(""""type":"cue","cue":"working""""); run(5_000)
        mesh.answers["voice.resume"] = { json("""{"state":{"state":"live","muted":false,"seq":3},"events":[{"conversation":"c1","seq":3,"type":"cue","cue":"done"}]}""") }
        mesh.online(false); run(500); phone.cues.clear(); mesh.online(true); run(5_000)
        assertEquals(listOf(Cue.DONE), phone.cues); assertFalse(state.working)
    }

    @Test fun `back from a reconnect that needed no new offer is heard`() = world {
        connect(); phone.cues.clear()
        event(""""type":"state","state":"connecting","muted":false,"reconnecting":true"""); run(1_000)
        event(""""type":"state","state":"live","muted":false"""); run(500)
        assertEquals(listOf(Cue.CONNECTING, Cue.LISTENING), phone.cues)
    }

    @Test fun `only the phone's own words are said`() = world {
        mesh.answers["voice.start"] = { throw LinkException("voiceFailed", "The voice conversation failed.") }
        controller.tap(); run(3_000)
        assertFalse("English" in phone.said.toString() || "voice conversation" in phone.said.toString())
        assertEquals("shown all the same", "The voice conversation failed.", state.detail)
    }

    @Test fun `each reason the link has is told for itself`() {
        val told = listOf("", "appOutdated", "nodeOutdated", "wrongNode", "noHub", "unpaired").map { error ->
            var problem: Problem? = null
            world { mesh.nodes.value = listOf(mesh.node(false, error)); controller.tap(); run(20_000); problem = state.problem }
            problem
        }
        assertEquals(told.toString(), told.size, told.toSet().size)
    }

    @Test fun `a long press never starts, and answers when there is nothing to end`() = world {
        controller.hold(); run(500)
        assertEquals(listOf(Cue.ENDED), phone.cues); assertEquals(Phase.IDLE, state.phase); assertTrue(phone.opened.isEmpty())
        connect(); controller.hold(); run(10); controller.hold(); run(1_000)
        assertEquals("one end, one sound", 2, phone.cues.count { it == Cue.ENDED })
        assertEquals(Phase.IDLE, state.phase)
        assertEquals(1, phone.opened.size)
    }

    @Test fun `pause only silences and play only opens`() = world {
        controller.pause(); run(500)
        assertTrue("pause starts nothing", phone.opened.isEmpty())
        assertFalse(state.playing)
        controller.play(); run(400); phone.last.connected(); event(""""type":"state","state":"live","muted":false"""); run(300)
        assertTrue(state.playing)
        controller.play(); run(300); assertFalse("play does not mute", state.muted)
        controller.pause(); run(300); assertTrue(state.muted); assertFalse("so the button now sends play", state.playing)
        controller.pause(); run(300); assertTrue(state.muted)
        controller.play(); run(300); assertFalse(state.muted); assertTrue(phone.last.micOn)
    }

    @Test fun `play takes over what the voice offered to take over`() = world {
        mesh.answers["voice.start"] = { throw LinkException("voiceBusy", "") }
        controller.play(); run(1_000); controller.play(); run(1_000)
        assertTrue("takeover" in mesh.last("voice.start"))
    }

    @Test fun `no way to a start goes around the lock`() = world {
        phone.lockedOut = true
        for (way in listOf(controller::tap, controller::start, controller::play)) {
            way(); run(500)
            assertEquals(Problem.LOCKED, state.problem)
        }
        assertTrue(phone.opened.isEmpty()); assertEquals(0, mesh.count("voice.start"))
    }

    @Test fun `a conversation that is on goes on when the phone locks`() = world {
        connect(); phone.lockedOut = true
        controller.pause(); run(200); controller.play(); run(300)
        assertTrue(phone.last.micOn)
    }

    @Test fun `sound taken for good ends the conversation after a while`() = world {
        connect(); phone.cues.clear()
        controller.audioFocus(false, forGood = true); run(59_000)
        assertEquals(listOf(Cue.HELD), phone.cues); assertTrue(state.held)
        run(3_000)
        assertEquals(Problem.SOUND_TAKEN, state.problem); assertEquals(1, mesh.count("voice.stop"))
        assertEquals(listOf<Phrase>(Phrase.Trouble(Problem.SOUND_TAKEN)), phone.said)
    }

    @Test fun `sound taken for good and asked back stays`() = world {
        connect()
        controller.audioFocus(false, forGood = true); run(30_000); controller.tap(); run(120_000)
        assertTrue(state.active); assertFalse(state.held); assertTrue(phone.last.micOn)
    }

    @Test fun `no network is heard at once, and its return too`() = world {
        connect(); phone.cues.clear()
        controller.networkLost(); run(10)
        assertEquals(listOf(Cue.CONNECTING), phone.cues); assertTrue(state.reconnecting)
        run(1_000); controller.networkChanged(); run(6_000)
        assertEquals("the connection never noticed", Cue.LISTENING, phone.cues.last()); assertFalse(state.reconnecting)
        run(60_000); assertTrue(state.active)
    }

    @Test fun `the end of the service keeps the offer to take over`() = world {
        mesh.answers["voice.start"] = { throw LinkException("voiceBusy", "") }
        controller.tap(); run(3_000)
        controller.quit(); run(100)
        assertTrue(state.canTakeOver)
        controller.tap(); run(3_000)
        assertTrue("takeover" in mesh.last("voice.start"))
    }

    @Test fun `a microphone that gives nothing is told, once, and so is its return`() = world {
        connect(); phone.cues.clear()
        phone.last.deaf(true); phone.last.deaf(true); run(100)
        assertEquals(Face.DEAF, state.face); assertEquals(listOf(Cue.FAILED), phone.cues)
        assertEquals(listOf<Phrase>(Phrase.Trouble(Problem.MICROPHONE_SILENT)), phone.said)
        assertTrue("the assistant still speaks", state.active && phone.last.playing)
        phone.last.deaf(false); run(200)
        assertEquals(Face.STANDBY, state.face); assertEquals(Cue.LISTENING, phone.cues.last()); assertTrue(phone.last.micOn)
    }

    @Test fun `the sounds that invite to speak do not go into an open microphone`() = world {
        connect(); controller.tap(); run(100); controller.tap(); run(50)
        assertFalse(state.muted); assertFalse("not yet", phone.last.micOn)
        run(120); assertTrue("at once after it", phone.last.micOn)
        event(""""type":"offer-wanted","request":1,"muted":false"""); run(300); phone.last.connected(); run(300)
        assertTrue(phone.last.micOn)
        assertEquals(emptyList<Cue>(), phone.cuesIntoOpenMic.filter { it == Cue.LISTENING || it == Cue.UNMUTED })
    }

    @Test fun `muted within the sound stays muted`() = world {
        connect(); controller.tap(); run(100); controller.tap(); run(50); controller.tap(); run(1_000)
        assertTrue(state.muted); assertFalse(phone.last.micOn)
    }

    @Test fun `a start silences whatever the phone is saying and claims the microphone first`() = world {
        controller.tap(); run(0)
        assertTrue(phone.hushed > 0)
    }

    @Test fun `keys that do not open are told apart from no pairing`() = world {
        phone.home = null; phone.keysUnreadable = true
        controller.tap(); run(100)
        assertEquals(Problem.KEYS_UNREADABLE, state.problem)
    }

    @Test fun `the half of a lost connection that is told first is not taken for its return`() = world {
        connect(); phone.cues.clear()
        controller.networkLost(); run(5_000)
        phone.last.listener.onState("disconnected", "connected"); run(5); phone.last.disconnected(); run(500)
        assertEquals("no invitation to speak without a network", 0, phone.cues.count { it == Cue.LISTENING })
        assertTrue(state.reconnecting)
    }

    @Test fun `sound and link back together are one sound`() = world {
        connect(); mesh.online(false); phone.last.failed(); run(3_000); phone.cues.clear()
        mesh.online(true); run(5); phone.last.connected(); run(1_000)
        assertEquals(1, phone.cues.count { it == Cue.LISTENING }); assertTrue(phone.last.micOn)
    }

    @Test fun `the link back without the sound does not invite to speak`() = world {
        connect(); mesh.online(false); phone.last.failed(); run(3_000); phone.cues.clear()
        mesh.online(true); run(500)
        assertEquals(0, phone.cues.count { it == Cue.LISTENING }); assertTrue(state.reconnecting)
    }
}
