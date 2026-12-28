# AgentDeck Voice — design and contract

A separate native Android app (Kotlin). One purpose: control everything in AgentDeck by talking, without looking at
the screen. Beside `mobile/` (the Capacitor app) and no part of it: an application and a build of its own.

## 1. Architecture

    phone  <== WebRTC audio, direct ==>  OpenAI gpt-live
      |                                     ^
      | mesh link (Noise XX over WS,        | sideband WebSocket, API key, tools
      | direct or through the relay)        |
      +---------------> AgentDeck desktop --+

* The phone owns the microphone, the RTCPeerConnection and the playback. It holds NO API key and executes NO tools.
* The desktop posts the phone's SDP offer to `/v1/live/sessions`, attaches the sideband and runs the existing Live Mode
  engine and its toolbox. The phone replaces the desktop's hidden audio page and nothing else.
* Audio never goes through the desktop or relay. The link carries only control messages.
* Other computers paired with the desktop are reached by the desktop's existing tools. The phone talks to one "home"
  computer at a time.

## 2. Wire contract (version 1)

Transport: the link of `src/mesh/web-client.js` / `web-link.js` / `protocol.js`, peer kind `mobile`. The phone pairs
exactly like the Capacitor app does. Only a peer with control reaches these methods (links.js already checks).
`host.info` gains `voice: 1` when Live Mode is available on that computer.

### Phone -> desktop (requests)

| method | params | result |
|---|---|---|
| `voice.start` | `{ v:1, sdp, muted, locale:"bg"|"en", output:"speaker"|"earpiece"|"wired"|"bluetooth", takeover?:bool }` | `{ conversation, sdp }` (the SDP answer) |
| `voice.offer` | `{ conversation, request, sdp }` - the new offer asked for by `offer-wanted` | `{ sdp }` |
| `voice.peer` | `{ conversation, ice, connection, muted, error? }` - RTCPeerConnection state, on change | `true` |
| `voice.mute` | `{ conversation, on }` | `{ muted }` |
| `voice.text` | `{ conversation, text }` | `true` |
| `voice.action` | `{ conversation, viewId, action, value? }` - a tapped card (optional use) | `{ handled }` |
| `voice.stop` | `{ conversation }` | `true` (idempotent) |
| `voice.resume` | `{ conversation, seq }` - after the link came back | `{ state, events }`: events after `seq`, or `events:null` when too old |

The offer travels WITH `voice.start`, complete with its ICE candidates: one round trip, no waiting.
Errors carry `.code`: `voiceUnavailable`, `voiceNoKey`, `voiceBusy` (a conversation is on elsewhere and `takeover` was
not given), `voiceGone` (unknown or ended conversation), `voiceFailed` (with a readable message), `invalidData`.

### Desktop -> phone (event name `voice`)

`{ conversation, seq, type, ... }`, seq rises by one per event:

* `state` `{ state:"connecting"|"live"|"standby"|"error"|"off", muted, reason?, error?, errorCode? }`
* `offer-wanted` `{ request }` - the desktop reconnects the OpenAI session: build a fresh peer connection, answer with `voice.offer`
* `mute` `{ on }`, `duck` `{ on }`, `close` `{}` (tear the peer connection down)
* `cue` `{ cue:"working"|"done"|"failed"|"confirm"|"arrival" }` - for earcons: a tool started running / the work ended / failed / a critical action waits for a yes / a session's answer arrived
* `activity` `{ id, tool, label, state }`, `transcript` `{ who:"user"|"assistant", id, delta, final }`, `view` (confirm cards only)
* levels are NOT sent: the phone measures its own audio.

### Lifetime

* One conversation at a time per desktop, wherever it runs. The desktop window shows that a phone holds it.
* Link lost: the audio goes on (it does not use the link). The desktop keeps the conversation 45 s waiting for
  `voice.resume`, then ends it. The phone does the same from its side, and says so aloud.
* Phone unpaired, `voice.stop`, `close`, standby auto-end, max minutes: the session ends at once at OpenAI too.
  No path may leave a billed session or an open microphone behind.

### Voice-only behaviour

A phone conversation runs the engine in `audioOnly` mode: no `show`/`dismiss`, no "it is on the screen"; prompts say
the user cannot see anything. Lists: say the count, then at most three, offer the rest. Long answers: summary, then
"искаш ли подробности". Spoken acknowledgement before slow work, spoken result after it. Tools that show things in the
desktop window stay available (the user may be walking back to it) but are never a substitute for speaking.

## 3. Phone experience (eyes-free)

* Ways to start: open the app (connects at once), headset button / long press (`ACTION_VOICE_COMMAND`), assistant
  gesture (`ACTION_ASSIST`), Quick Settings tile, notification action. The microphone is open in a
  conversation only.
* Screen: the entire surface is one button. Tap = start / mute / unmute. Hold = end. No small targets.
  On watch (section 6) a tap talks and a hold ends the watch.
  Every state has a distinct earcon and haptic; the screen only repeats what the ear already knows.
* A foreground service (`microphone`, `mediaPlayback`) keeps a conversation alive with the screen off, and stays through
  a watch. An app with a foreground service keeps its network in Doze, so a watch holds no processor lock: the
  computer's word wakes the processor, and what handles it asks for time (10 s for word, 60 s for a wake, 90 s for a
  lost link, 30 s for a changed network). An alarm every 10 minutes (`setAndAllowWhileIdle`) asks after the link and the
  watch, for a link that died in silence. Without its microphone right (the service was brought back by Android) the
  phone tells the news itself and says to open the app.
* A dead audio path is known by counting what comes (`PathWatch`): nothing for 2.25 s although the way was asked after at
  least four times. The phone then reports `voice.peer` `failed` and the desktop asks for a new offer. Gaps of 2 s that
  heal by themselves change nothing.
* A headset: a start waits for its voice link before the answer is applied (3 s at most), so the first word is not cut,
  and asks for that link only after its own sound has ended.
* Silence is never ambiguous: a soft "working" tick while tools run longer than ~1.2 s; distinct sounds for listening,
  standby, muted, done, failed, confirm, link lost, on watch, woken, ended.
* When there is no session to speak with (no link, no key, error), Android TextToSpeech says what is wrong, in Bulgarian
  or English.
* Between conversations: optional spoken notice from local TTS "Сесия X отговори" (from the link's `live` events), free
  of any OpenAI cost. On watch it is silent: there the watch says what there is to say.
* Fast: WebRTC factory pre-warmed, link kept up while the app or service is active, offer made before the link call.

Privacy: no transcript or session content in logcat; identity and peers encrypted with an Android Keystore key.

## 4. Kotlin modules

* `:link` — pure JVM Kotlin, no Android: Noise, web link, mesh protocol, pairing, reconnect. Package `com.mitrevstudio.agentdeck.voice.link`.
* `:app` — Android. Package and applicationId `com.mitrevstudio.agentdeck.voice`. minSdk 28, target/compile 36.

Public surface of `:link` (the app codes against this; an in-memory fake implements it in app tests):

```kotlin
data class Identity(val publicKeyHex: String, val privateKeyHex: String)          // Identity.generate()
@Serializable data class Peer(val id: String, val key: String, val name: String, val kind: String,
    val address: String = "", val port: Int = 0, val pairedAt: Long = 0)
data class Node(val id: String, val name: String, val kind: String, val online: Boolean, val error: String,
    val via: String, val direct: Boolean, val relayOnly: Boolean, val outdated: Boolean)
class LinkException(val code: String, message: String) : Exception(message)
data class LinkEvent(val node: String, val name: String, val data: JsonElement)

interface MeshClient {
    val nodes: StateFlow<List<Node>>
    val events: SharedFlow<LinkEvent>            // never drops a "voice" event of a live link; order kept
    fun start(); fun stop(); fun pause(); fun resume(); fun retryNow(drop: List<String> = emptyList())
    suspend fun call(node: String, method: String, params: JsonObject = JsonObject(emptyMap()), timeoutMs: Long = 15_000): JsonElement
    suspend fun pairAll(payload: String): List<Peer>                 // "AGENTDECK-PAIR:2:..." QR / pasted text
    suspend fun pairDirect(address: String, port: Int, code: String): Peer
    suspend fun forget(node: String)
}
fun createMeshClient(identity: Identity, peers: List<Peer>, name: String, version: String,
    onPeersChanged: (List<Peer>) -> Unit, log: (String) -> Unit): MeshClient
```

## 5. Wire details as built on the desktop

Starting
* `v` is 1. SDP: at most 32 KB, starts with `v=0`, has an `m=audio ` line. Timeout for `voice.start`: at least 30 s; on a timeout send `voice.stop {}` (no `conversation`: stops whatever this phone holds, a pending start included).
* `locale` is the language to start in only when none is chosen on the computer (Live Mode settings there).
* The answer to `voice.start` precedes every event on the wire. A client handing frames to another coroutine must buffer `voice` events of a conversation it does not know yet.
* Send `voice.peer` as soon as the answer is applied: 20 s of silence ends the conversation; so does losing the link before any call naming the conversation.

After any link change: `voice.resume {conversation, seq}` within 45 s; events are held until then, reconnecting alone does not stop the clock. `state` = `{state, muted, seq, reconnecting?, offerWanted?, confirm?}`; `events` null = too much missed; continue from `state.seq`.

New offer: `offer-wanted {request, muted}` expects `voice.offer` within 30 s; the same request with the same SDP returns the same answer (safe to repeat). A request nobody asked for: `invalidData`, conversation goes on. `voiceGone` for the own conversation: it is over. `voice.peer` takes an optional `request` (0 = first offer); do not report states of a connection the phone closed itself.

Events
* `close` tears down the peer connection only; the conversation is over on `state` `off`/`error`.
* Those carry `reason`: stopped, replaced, takeover, window, unpaired, linkLost, unanswered, sleep, quit, error, or an engine code (idle, timeCap); maybe `error` (desktop's language) and `errorCode`.
* `state: connecting` may have `reconnecting: true`. A phone's own `voice.mute` is not echoed: mute locally first.
* `activity.kind`: tool | session | notice (`tool` empty for the last two).
* `view`: `{op: show|update|dismiss, view: {id, view:"confirm", props:{confirmationId}, data:{text, state}}}`; answer with `voice.action {conversation, viewId: view.id, action:"yes"|"no", value: confirmationId}`.

Not a mobile peer with control: `notAllowed`.

The watch (section 6) as the phone uses it
* `voice.start` carries `watch` and `brief` as set, `host.info` is not asked: an older desktop ignores them.
* The phone gives the watch up only when the woken conversation can be heard. A start that fails before that: it tells
  the news itself, sends `voice.watched`, then `voice.watch`. A conversation from a watch that breaks off later: it asks
  `voice.watch` with the old id, and if that is active again, takes it back.
* `news` with the same items under a new number (the desktop sends it after a failed start) is not told twice.
* `voice.unwatch` without an answer is sent again with the next link.

Harness: `node scripts/voice-link-server.cjs --port 17421 --control 17422 --address 10.0.2.2 --listen 127.0.0.1 [--answer ./peer.cjs]` in the root of the repository; commands in its header.

After the first review: unpairing sends `state off` (`unpaired`) and `close` before the mesh `forget`; a link lost past 45 s shows only as `voiceGone` on `voice.resume`; after a yes to something that ends the conversation (quit, forget this phone, port change) it stays live about 8 s for a spoken goodbye.

## 6. Watch: waiting for free, and waking up with the answer (contract, version 1 extended)

Two states only for a phone: a live conversation (billed), or a **watch** (nothing open at OpenAI, microphone closed,
only the link to the desktop). There is no billed standby on a phone any more.

### When a conversation becomes a watch
* The desktop runs a phone's session with no service-side idle policy (`idleTimeoutS` 0 for it, whatever the window's
  setting is) and measures the silence itself. After `watch.after` seconds in which nobody spoke, no tool or backend
  work ran, no confirmation waited and no announcement was owed or being spoken, it ends the session at OpenAI and
  opens a watch.
* At once (after its short spoken word) when the user asks: "wait", "wake me when it is done" - the tool `stand_by`,
  `{ wake_for?: "mine" | "all" }`, only in phone conversations.
* End / hold, unpairing, quit, an error, takeover: no watch.

### What wakes it
* "mine" (default): sessions given work in this conversation or an earlier one of the same watch chain (started, sent
  to, answered, or waited for by voice), when they finish or wait for the user. "all": every session.
* Limits against a bill nobody asked for: news within 2 s is one wake; at most 12 wakes in an hour (past that the phone
  tells it with its own voice); a woken conversation in which the user says nothing goes back to the watch 15 s after
  the assistant's last word; a watch ends by itself after 8 h.

### Wire
`host.info` gains `voiceWatch: 1`. Without it the phone behaves as before.

* `voice.start` gains optional `watch: { after: 10..300 }` (this phone can watch; absent: never a watch), `brief: bool`,
  and `wake: "<watch id>"`: go on from that watch - because of its news, or because the user tapped. The new session is
  seeded with the conversation so far. An unknown or ended watch id is no error: a plain start.
* The end of a conversation that becomes a watch: `state { state:"off", reason:"watch", watch:{ id, awaited, scope } }`,
  then `close`. `awaited`: how many sessions still work.
* Event name `voice-watch` (not `voice`): `{ watch, seq, type:"news", items:[{ kind:"finished"|"waiting", title }], wake:bool }`
  (`wake:false`: over the limit - tell it locally), `{ watch, seq, type:"changed", awaited }`, `{ watch, seq, type:"over", reason }`.
* `voice.watch { watch }` -> `{ active, awaited, scope, seq, news: items, wake }`: asked after every new link, since an event
  may have been lost with the old one. News stays there until a `voice.start` with `wake` takes it, or `voice.watched`.
* `voice.watched { watch, seq }` -> `true`: the news up to seq was told by the phone's own voice.
* `voice.unwatch { watch }` -> `true`, idempotent.
A watch survives the loss of the link (to its 8 h end), belongs to the peer that opened it, lives in memory only. One per
phone; a plain `voice.start` of that phone ends it. News that comes while the start is under way is told in it.

### A locked phone
* `voice.start` has `locked: true` when the phone is locked: nothing critical is done and nothing is typed in a terminal,
  the assistant says to unlock. `voice.peer` with `locked: false` lifts it, once the phone is unlocked: it looks every
  second while it counts as locked, besides Android's own word (ACTION_USER_PRESENT), which can be missed. A lock that comes
  in the middle of a conversation changes nothing. An older desktop ignores both.

### A woken conversation
The assistant speaks first, without being spoken to: which session, and the answer itself in one to three sentences
(or the question it waits with), then listens. In a live conversation an awaited session's answer is told the same way,
at a pause; for others the old "ask whether they want to hear it" stays.

### No silent waiting
In a phone conversation `wait_for_session` waits at most 4 s; then it returns `working` with a note that the answer will be told
when it comes, the assistant says so in one short sentence, and the user can go on with something else.

### Brief at the start
`brief:true` and not `wake`: when sessions finished since this phone's last conversation or wait for the user, the
assistant opens with one sentence of counts ("Two finished, one waits for you"). Nothing new: it stays silent and
listens. A user who speaks first is not interrupted.

### On the phone
`Phase.WATCH`. Tap: talk (`wake: id`). Hold: end the watch. The microphone is closed for the whole of it, without
exception. The headset button, the assistant gesture, the tile and the notification talk, as between conversations. A wake: a sound of its own, then the start; the microphone opens as in any start. If it cannot start (no
key, OpenAI away, a phone call, locked and not allowed): the phone's own voice says which session answered; after a
phone call the news is told when the call is over. The service stays in the foreground with its microphone right, the
CPU lock is held only as long as the link needs it, and nothing is lost in Doze. Settings: watch on/off (on), after how
long (30 s), brief on/off (on).
