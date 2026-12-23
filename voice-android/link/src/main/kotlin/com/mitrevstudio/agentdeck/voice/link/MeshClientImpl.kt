package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import java.util.UUID

internal const val MAX_NAME = 60

/** src/mesh/protocol.js: nodes of another protocol cannot talk; one of a lower level can, but not about everything. */
private const val PROTOCOL = 1
private const val LEVEL = 2

private const val MAX_HOPS = 8
private const val MAX_TUNNELS = 32
private const val MAX_ROUTES = 512

/** Pieces of a tunnel under way at once: what a relay of level 2 takes; an older one gets one at a time. */
private const val TUNNEL_AHEAD = 8

private const val RECONNECT_MIN_MS = 2_000L
private const val RECONNECT_MAX_MS = 30_000L

/** After a link that had worked for a while drops, the first try comes sooner. */
private const val RECONNECT_FAST_MS = 250L
private const val STEADY_MS = 10_000L

private const val CONNECT_TIMEOUT_MS = 10_000L

/** How long the direct way alone is tried when a relay reaches the node too (the phone left that network). */
private const val DIRECT_HEAD_START_MS = 1_500L
private const val HELLO_TIMEOUT_MS = 10_000L
private const val PAIR_TIMEOUT_MS = 20_000L
private const val ROUTE_TIMEOUT_MS = 20_000L

/** Once retryNow doubts them: how long a link may stay silent, and how long a try under way still gets. */
private const val PROBE_MS = 2_000L
private const val ATTEMPT_MS = 3_000L

/** What may wait for a slow collector of events before others than "voice" are dropped; and those (WAITING_LIMIT). */
private const val WAITING_EVENTS = 2_048
private const val WAITING_CHARS = 8L * 1024 * 1024
private const val WAITING_LIMIT = 4

private const val VOICE = "voice"

private class Route(val id: String, val path: List<String>, val web: Boolean)

/**
 * All state is confined to [confined], one coroutine at a time: what does not suspend is atomic. Each paired node has a
 * [Session], a coroutine that keeps one link to it; a session is replaced, never reused, by stop, forget and pairing.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class MeshClientImpl(
    private val keys: KeyPair,
    initialPeers: List<Peer>,
    name: String,
    private val version: String,
    private val onPeersChanged: (List<Peer>) -> Unit,
    log: (String) -> Unit,
) : MeshClient {
    private val name = name.take(MAX_NAME)
    private val selfKey = keys.publicKey.toHex()
    private val selfId = nodeIdOf(keys.publicKey)
    private val log: (String) -> Unit = { line -> runCatching { log(line) } }

    private val confined = Dispatchers.Default.limitedParallelism(1)
    private val scope = CoroutineScope(
        SupervisorJob() + confined + CoroutineExceptionHandler { _, e -> this.log("unexpected: ${e.javaClass.simpleName}") },
    )

    private val peers = LinkedHashMap<String, Peer>()
    private val sessions = HashMap<String, Session>()
    private val tunnels = HashMap<String, Tunnel>()

    /** Nodes known to be relays only, from their hello or a pairing code; kept while this client lives. */
    private val relays = HashSet<String>()

    /** What each directly linked node can reach, by its id. */
    private val routes = MutableStateFlow<Map<String, List<Route>>>(emptyMap())
    private val paused = MutableStateFlow(false)

    /** The scope of everything between start and stop; null when stopped. */
    private var running: CoroutineScope? = null
    private var pairings = 0

    private val _nodes: MutableStateFlow<List<Node>>
    override val nodes get() = _nodes.asStateFlow()

    private val _events = MutableSharedFlow<LinkEvent>(extraBufferCapacity = 256)
    override val events = _events.asSharedFlow()
    private val waitingEvents = Channel<Pair<LinkEvent, Int>>(Channel.UNLIMITED)
    private var waitingCount = 0
    private var waitingChars = 0L

    private val saves = Channel<Pair<List<Peer>, CompletableDeferred<Unit>>>(Channel.UNLIMITED)

    init {
        for (peer in initialPeers) cleaned(peer)?.takeIf { it.id != selfId }?.let { peers[it.id] = it }
        _nodes = MutableStateFlow(describe())
        // A slow collector holds up this coroutine, not the links that bring the events.
        scope.launch {
            for ((event, size) in waitingEvents) {
                _events.emit(event)
                waitingCount--
                waitingChars -= size
            }
        }
        scope.launch(Dispatchers.IO) {
            for ((list, done) in saves) {
                runCatching { onPeersChanged(list) }.onFailure { this@MeshClientImpl.log("saving the peers failed: ${it.javaClass.simpleName}") }
                done.complete(Unit)
            }
        }
    }

    // ---------- the surface ----------

    override fun start() = confined {
        if (running != null) return@confined
        running = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext.job))
        peers.values.forEach(::keepLinked)
    }

    override fun stop() = confined {
        val stopped = running ?: return@confined
        running = null
        // The tunnelled links first: their last words go through the others.
        sessions.values.sortedBy { it.link?.direct == true }.forEach { it.link?.peerLink?.close(1001, "going away") }
        sessions.clear()
        tunnels.values.toList().forEach(Tunnel::end)
        routes.value = emptyMap()
        stopped.cancel()
        publish()
    }

    override fun pause() = confined { paused.value = true }

    override fun resume() = confined {
        if (paused.compareAndSet(expect = true, update = false)) sessions.values.forEach { it.wake.trySend(Unit) }
    }

    override fun retryNow(drop: List<String>) = confined {
        val current = running ?: return@confined
        if (paused.value) return@confined
        for (session in sessions.values.toList()) {
            val link = session.link
            when {
                link == null -> {
                    session.wake.trySend(Unit)
                    session.attempt?.let { current.launch { giveUpUnlessLinked(session, it) } }
                }
                session.peer.id in drop -> remake(session, link)
                else -> current.launch {
                    // A pairing under way is not cut off: its tunnel may go through a link that is slow to answer.
                    if (!link.peerLink.probe(PROBE_MS) && pairings == 0) remake(session, link)
                }
            }
        }
    }

    override suspend fun call(node: String, method: String, params: JsonObject, timeoutMs: Long): JsonElement =
        withContext(confined) {
            val link = sessions[node]?.link ?: throw LinkException("offline", "That computer is not connected.")
            link.peerLink.call(method, params, timeoutMs)
        }

    override suspend fun forget(node: String) = withContext(confined) {
        forget(node, tell = true)?.await()
        Unit
    }

    private fun confined(block: () -> Unit) {
        scope.launch { block() }
    }

    // ---------- what is shown and kept ----------

    private fun publish() {
        _nodes.value = describe()
    }

    private fun describe(): List<Node> {
        val noHub = peers.values.none { it.address.isNotEmpty() }
        return peers.values.map { peer ->
            val session = sessions[peer.id]
            val link = session?.link
            Node(
                id = peer.id,
                name = peer.name,
                kind = peer.kind,
                online = link != null,
                error = if (link != null) "" else if (noHub) "noHub" else session?.error.orEmpty(),
                via = link?.via.orEmpty(),
                direct = link?.direct == true,
                relayOnly = peer.id in relays,
                outdated = link != null && link.level < LEVEL,
            )
        }
    }

    private fun save(): Deferred<Unit> = CompletableDeferred<Unit>().also { saves.trySend(peers.values.toList() to it) }

    /** False when so much waits that this event cannot be kept and must not be dropped. */
    private fun offer(event: LinkEvent, size: Int): Boolean {
        val load = maxOf(waitingCount.toDouble() / WAITING_EVENTS, waitingChars.toDouble() / WAITING_CHARS)
        if (load >= WAITING_LIMIT) return event.name != VOICE
        if (load >= 1 && event.name != VOICE) return true
        waitingCount++
        waitingChars += size
        waitingEvents.trySend(event to size)
        return true
    }

    // ---------- keeping a link to each node ----------

    private class Session(val peer: Peer) {
        lateinit var job: Job

        /** Ends a wait before the next try. */
        val wake = Channel<Unit>(Channel.CONFLATED)
        var link: Link? = null
        var error = ""

        /** The try under way. */
        var attempt: Deferred<Link>? = null

        /** Nothing to try until some hub has a route to it. */
        var idle = false

        /** The link was given up as dead: the next try is made at once. */
        var remake = false
    }

    private fun keepLinked(peer: Peer) {
        val current = running ?: return
        val session = Session(peer)
        sessions[peer.id] = session
        session.job = current.launch { session.keepLinked(current) }
    }

    private suspend fun Session.keepLinked(current: CoroutineScope) {
        var wait = 0L
        while (true) {
            if (paused.value) {
                paused.first { !it }
                wait = 0
            }
            if (wait > 0) {
                if (withTimeoutOrNull(wait) { wake.receive() } != null) wait = 0
                if (paused.value) continue
            }
            wake.tryReceive()
            val up = try {
                tryOnce(current)
            } catch (e: LinkException) {
                if (e.code == "unpaired" && peer.address.isNotEmpty() && peer.id in relays) {
                    log("dropped ${label(peer)}: the relay does not know this phone any more")
                    forget(peer.id, tell = false)
                    return
                }
                error = e.code
                publish()
                wait = if (wait < RECONNECT_MIN_MS) RECONNECT_MIN_MS else minOf(2 * wait, RECONNECT_MAX_MS)
                if (peer.address.isEmpty() && routeTo(peer.id) == null) {
                    idle = true
                    wake.receive()
                    idle = false
                    wait = 0
                }
                continue
            } ?: continue // given up for a new one
            val since = System.nanoTime()
            up.peerLink.closed.await()
            lose(this, up)
            wait = when {
                remake -> 0
                System.nanoTime() - since >= STEADY_MS * 1_000_000 -> RECONNECT_FAST_MS
                else -> RECONNECT_MIN_MS
            }
            remake = false
        }
    }

    /** One try, with [Session.link] set when it succeeds; null when retryNow gave it up. */
    private suspend fun Session.tryOnce(current: CoroutineScope): Link? = supervisorScope {
        val attempt = async { dial(this@tryOnce, current) }
        this@tryOnce.attempt = attempt
        try {
            attempt.await()
        } catch (e: CancellationException) {
            currentCoroutineContext().ensureActive()
            null
        } catch (e: LinkException) {
            throw e
        } catch (e: Exception) {
            // Whatever it was, it must not end the session: the next try comes as after any other failure.
            log("a try to reach ${label(peer)} failed: ${e.javaClass.simpleName}")
            throw LinkException("unreachable", "The connection failed.")
        } finally {
            this@tryOnce.attempt = null
        }
    }

    /** A try begun on a network that is gone would hang until its timeouts; each gets its fair time first. */
    private suspend fun giveUpUnlessLinked(session: Session, attempt: Deferred<Link>) {
        delay(ATTEMPT_MS)
        if (session.attempt === attempt && session.link == null && pairings == 0) attempt.cancel()
    }

    private fun remake(session: Session, link: Link) {
        if (session.link !== link) return
        session.remake = true
        link.peerLink.abort("no answer")
        lose(session, link)
    }

    private fun up(session: Session, link: Link) {
        session.link = link
        session.error = ""
        if (link.name.isNotEmpty()) rename(session.peer.id, link.name)
        log("link up: ${label(session.peer)}${if (link.via.isEmpty()) "" else " via ${link.via.take(8)}"}")
        publish()
    }

    /** The link is out of the picture, a hub's routes and tunnels with it. */
    private fun lose(session: Session, link: Link) {
        if (session.link !== link) return
        session.link = null
        if (link.direct) {
            routes.value -= session.peer.id
            tunnels.values.filter { it.hub === link.peerLink }.forEach(Tunnel::end)
        }
        log("link down: ${label(session.peer)}")
        publish()
    }

    private suspend fun dial(session: Session, current: CoroutineScope): Link {
        val peer = session.peer
        val route = routeTo(peer.id)
        var failure = LinkException("unreachable", "No connected relay reaches that computer now.")
        suspend fun attempt(way: suspend () -> Link): Link? = try {
            way()
        } catch (e: LinkException) {
            failure = e
            null
        }
        suspend fun direct(timeoutMs: Long) = attempt {
            linkUp(session, dialer.open(peer.address, peer.port, timeoutMs), via = "", current)
        }
        if (peer.address.isEmpty()) {
            return route?.let { attempt { linkUp(session, openTunnel(it, current), it.path.first(), current) } } ?: throw failure
        }
        if (route == null) return direct(CONNECT_TIMEOUT_MS) ?: throw failure
        direct(DIRECT_HEAD_START_MS)?.let { return it }
        val slow = failure.code == "timeout"
        attempt { linkUp(session, openTunnel(route, current), route.path.first(), current) }?.let { return it }
        return (if (slow) direct(CONNECT_TIMEOUT_MS) else null) ?: throw failure
    }

    private val dialer = WebSocketDialer()

    // ---------- a link ----------

    /**
     * A link to [peer], from its first byte: nothing but a hello is taken from it until [greeted] says "", and then the
     * node is who it was paired as - its key was checked before, its id by its own word inside the channel.
     */
    private inner class Link(
        private val session: Session,
        socket: SecureSocket,
        val via: String,
    ) : PeerLink.Handler {
        private val peer = session.peer
        val peerLink = PeerLink(socket, this)
        val direct get() = via.isEmpty()

        /** "" once the node said a proper hello, else why there is no link. */
        val greeted = CompletableDeferred<String>()
        var name = ""
            private set
        var level = 1
            private set

        private var isUp = false

        override fun onEvent(name: String, data: JsonElement, size: Int) {
            when {
                name == "hello" && isUp -> renamed(data)
                name == "hello" -> {
                    val problem = hello(data)
                    // Up from here on: a hub's routes may be right behind its hello, and what they wake needs this link.
                    if (problem.isEmpty() && isCurrent()) up(session, this)
                    greeted.complete(problem)
                }
                !isUp -> Unit
                name == "forget" -> {
                    log("${label(peer)} forgot this phone")
                    forget(peer.id, tell = false)
                }
                name == "relay.routes" -> if (direct && isCurrent()) takeRoutes(peer.id, data)
                !offer(LinkEvent(peer.id, name, data), size) -> {
                    log("closing ${label(peer)}: its events are not taken")
                    peerLink.abort("too much waiting")
                }
            }
        }

        private fun hello(data: JsonElement): String {
            val protocol = data.number("protocol")
            return when {
                data.string("id") != peer.id -> "wrongNode"
                protocol != PROTOCOL.toDouble() -> if (protocol != null && protocol > PROTOCOL) "appOutdated" else "nodeOutdated"
                else -> {
                    name = data.string("name").orEmpty().take(MAX_NAME)
                    level = data.number("level")?.toInt()?.takeIf { it != 0 } ?: 1
                    val relayOnly = ((data as JsonObject)["relayOnly"] as? JsonPrimitive)?.booleanOrNull == true
                    if (relayOnly) relays += peer.id else relays -= peer.id
                    isUp = true
                    ""
                }
            }
        }

        /** A hello again: the node was renamed. Nothing else changes on a live link. */
        private fun renamed(data: JsonElement) {
            val next = data.string("name").orEmpty().take(MAX_NAME)
            if (data.string("id") != peer.id || next.isEmpty()) return
            name = next
            if (isCurrent()) rename(peer.id, next)
        }

        private fun isCurrent() = sessions[peer.id] === session

        /** Only a hub's tunnel traffic: a phone serves nothing. */
        override suspend fun onRequest(method: String, params: JsonElement): JsonElement {
            if (method != "relay.data" && method != "relay.close") throw LinkException("unknownMethod", "A phone serves nothing.")
            val tunnel = params.string("id")?.let(tunnels::get)?.takeIf { it.hub === peerLink }
                ?: throw LinkException("invalidData", "Invalid tunnel")
            if (method == "relay.close") tunnel.end() else tunnel.receive(params.string("data"))
            return JsonPrimitive(true)
        }
    }

    /** Over a fresh pipe: the handshake, whose key must be the one paired with, then hellos both ways. */
    private suspend fun linkUp(session: Session, pipe: MessagePipe, via: String, current: CoroutineScope): Link {
        val peer = session.peer
        val channel = handshake(pipe, keys)
        if (channel.remoteKey != peer.key) {
            channel.socket.close(1008, "wrong node")
            throw LinkException("wrongNode", "Another computer answered there.")
        }
        val link = Link(session, channel.socket, via)
        try {
            // Undispatched: it ends the link when it is cancelled, so it has to have begun.
            current.launch(start = CoroutineStart.UNDISPATCHED) {
                link.peerLink.run()
                val reason = link.peerLink.closed.await().reason
                link.greeted.complete(if (reason == "unpaired") "unpaired" else "closed")
            }
            link.peerLink.notify("hello", hello())
            val problem = withTimeoutOrNull(HELLO_TIMEOUT_MS) { link.greeted.await() } ?: "timeout"
            if (problem.isNotEmpty()) throw LinkException(problem, "No link to ${label(peer)}: $problem")
            return link
        } catch (e: Throwable) {
            link.peerLink.close(1000, "no hello")
            lose(session, link)
            throw e
        }
    }

    private fun hello() = buildJsonObject {
        put("id", selfId)
        put("name", name)
        put("kind", "mobile")
        put("version", version)
        put("protocol", PROTOCOL)
        put("level", LEVEL)
        put("relay", 0)
        put("port", 0)
    }

    private fun rename(id: String, name: String) {
        val peer = peers[id] ?: return
        if (peer.name == name) return
        peers[id] = peer.copy(name = name)
        save()
        publish()
    }

    // ---------- routes and tunnels ----------

    /** The best way through a connected hub: one that takes web links, then the shortest. */
    private fun routeTo(id: String): Route? =
        routes.value.values.flatten().filter { it.id == id }.minWithOrNull(compareBy({ !it.web }, { it.path.size }))

    /** Checked as a relay checks its neighbours': from the hub to the node, no loops, room for the phone in front. */
    private fun takeRoutes(hub: String, data: JsonElement) {
        if (data !is JsonArray || data.size > MAX_ROUTES) return
        val first = hub !in routes.value
        val list = data.mapNotNull { route ->
            val id = route.string("id")?.takeIf { it.isHex32() && it != selfId } ?: return@mapNotNull null
            val hops = (route as JsonObject)["path"] as? JsonArray ?: return@mapNotNull null
            if (hops.size !in 2 until MAX_HOPS) return@mapNotNull null
            val path = hops.map { hop -> (hop as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty() }
            val sound = path.first() == hub && path.last() == id && path.toSet().size == path.size && path.all { it.isHex32() && it != selfId }
            if (!sound) return@mapNotNull null
            Route(id, path, web = (route["web"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull == true)
        }
        routes.value += hub to list
        // Who had no way until now is tried at once; so is everybody this hub reaches when it has just come back.
        for (session in sessions.values) {
            if (session.link == null && (session.idle || first) && list.any { it.id == session.peer.id }) session.wake.trySend(Unit)
        }
    }

    private suspend fun openTunnel(route: Route, current: CoroutineScope): MessagePipe {
        if (!route.web) throw LinkException("nodeOutdated", "That computer, or one on the way to it, needs an AgentDeck update.")
        val hub = sessions[route.path.first()]?.link?.takeIf { it.direct }
            ?: throw LinkException("unreachable", "That relay is not connected.")
        if (tunnels.size >= MAX_TUNNELS) throw LinkException("unreachable", "Too many tunnels.")
        val ahead = if (hub.level >= 2) TUNNEL_AHEAD else 1
        val tunnel = Tunnel(UUID.randomUUID().toString(), hub.peerLink, current, ahead) { tunnels.remove(it.id) }
        tunnels[tunnel.id] = tunnel
        tunnel.open(listOf(selfId) + route.path, CONNECT_TIMEOUT_MS)
        return tunnel
    }

    // ---------- pairing ----------

    /** What a pairing code says of the node: another key or id is refused. */
    private class Expected(val key: String = "", val id: String = "", val invite: Boolean = false)

    override suspend fun pairDirect(address: String, port: Int, code: String): Peer =
        pairing { pairAt(address, port, code, Expected()) }

    override suspend fun pairAll(payload: String): List<Peer> {
        val decoded = withContext(Dispatchers.Default) { PairPayload.decode(payload) }
        return pairing { pairAll(decoded) }
    }

    private suspend fun <T> pairing(block: suspend () -> T): T = withContext(confined) {
        pairings++
        try {
            block()
        } finally {
            pairings--
        }
    }

    private suspend fun pairAll(payload: PairPayload): List<Peer> {
        val paired = ArrayList<Peer>()
        var failure: LinkException? = null
        payload.relay?.let { relay ->
            try {
                paired += alreadyLinked(relay) ?: pairAt(relay.address, relay.port, relay.invite, expected(relay))
                relays += relay.id
                publish()
            } catch (e: LinkException) {
                log("pairing with the relay failed: ${e.code}")
                failure = e
            }
        }
        val relayFailure = failure
        var computers = 0
        for (computer in payload.computers) {
            try {
                paired += alreadyLinked(computer) ?: when {
                    relayFailure != null -> throw relayFailure
                    payload.relay != null -> pairThroughHub(computer)
                    else -> pairAt(computer.address, computer.port, computer.invite, expected(computer))
                }
                computers++
            } catch (e: LinkException) {
                log("pairing with ${computer.id.take(8)} failed: ${e.code}")
                failure = failure ?: e
            }
        }
        if (computers == 0) throw checkNotNull(failure)
        return paired
    }

    private fun expected(entry: PairPayload.Entry) = Expected(entry.key, entry.id, invite = true)

    /**
     * The peer when it is paired under that key and linked. One that is only listed is paired again: a fresh code mends
     * what it names. An id paired under another key is refused before its invite is used up.
     */
    private fun alreadyLinked(entry: PairPayload.Entry): Peer? {
        val peer = peers[entry.id] ?: return null
        if (peer.key != entry.key) throw otherKey()
        return peer.takeIf { sessions[entry.id]?.link != null }
    }

    private suspend fun pairAt(address: String, port: Int, code: String, expected: Expected): Peer {
        val trimmed = address.trim()
        if (!isAddress(trimmed) || port !in 1..65535) throw LinkException("invalidData", "Not an address and port.")
        val host = trimmed.removeSurrounding("[", "]")
        val peer = pairOver(dialer.open(host, port, CONNECT_TIMEOUT_MS), code, expected)
        return keep(peer.copy(address = host, port = port))
    }

    private suspend fun pairThroughHub(computer: PairPayload.Entry): Peer {
        val current = running ?: throw LinkException("unreachable", "The client is not started.")
        withTimeoutOrNull(ROUTE_TIMEOUT_MS) { routes.first { routeTo(computer.id) != null } }
        val route = routeTo(computer.id) ?: throw LinkException("unreachable", "The relay does not reach that computer now.")
        return keep(pairOver(openTunnel(route, current), computer.invite, expected(computer)))
    }

    /** Over a fresh pipe: the handshake, then each side proves the code to the other, bound to this handshake. */
    private suspend fun pairOver(pipe: MessagePipe, code: String, expected: Expected): Peer {
        val channel = handshake(pipe, keys)
        if (expected.key.isNotEmpty() && channel.remoteKey != expected.key) {
            channel.socket.close(1008, "wrong key")
            throw LinkException("wrongKey", "The computer that answered is not the one in the pairing code (another key).")
        }
        if (channel.remoteKey == selfKey) {
            channel.socket.close(1008, "wrong node")
            throw LinkException("wrongNode", "That is this phone itself.")
        }
        val link = PeerLink(channel.socket, ServesNothing)
        return coroutineScope {
            launch(start = CoroutineStart.UNDISPATCHED) { link.run() }
            try {
                val proof = withContext(Dispatchers.Default) {
                    PairProof(code, initiator = selfKey, responder = channel.remoteKey, binding = channel.hash)
                }
                val started = link.call(
                    "pair.start",
                    buildJsonObject {
                        put("y", proof.share)
                        if (expected.invite) put("invite", inviteTag(code))
                    },
                    PAIR_TIMEOUT_MS,
                )
                val proofs = withContext(Dispatchers.Default) { proof.finish(started.string("y")) } ?: throw unproven()
                val finished = link.call(
                    "pair.finish",
                    buildJsonObject {
                        put("mac", proofs.own)
                        put("name", name)
                        put("kind", "mobile")
                        put("version", version)
                    },
                    PAIR_TIMEOUT_MS,
                )
                if (!sameProof(finished.string("mac"), proofs.expected)) throw unproven()
                val id = finished.string("id")
                if (id == null || !id.isHex32() || id == selfId || (expected.id.isNotEmpty() && id != expected.id)) {
                    throw LinkException("wrongNode", "Another computer answered there.")
                }
                Peer(
                    id = id,
                    key = channel.remoteKey,
                    name = finished.string("name").orEmpty().take(MAX_NAME),
                    kind = if (finished.string("kind") == "host") "host" else "desktop",
                    pairedAt = System.currentTimeMillis(),
                )
            } finally {
                link.close(1000, "paired")
            }
        }
    }

    /**
     * A node that says it is one paired under another key does not replace it (forget that one first): whoever knows one
     * code cannot take another node's place.
     */
    private suspend fun keep(peer: Peer): Peer {
        if (peers[peer.id]?.let { it.key != peer.key } == true) throw otherKey()
        endSession(peer.id, "paired again")
        peers[peer.id] = peer
        log("paired with ${label(peer)}")
        val saved = save()
        keepLinked(peer)
        publish()
        saved.await()
        return peer
    }

    // ---------- forgetting ----------

    /** Null when there was no such node; else completes once the shorter list was handed over. */
    private fun forget(id: String, tell: Boolean): Deferred<Unit>? {
        peers.remove(id) ?: return null
        relays -= id
        if (tell) sessions[id]?.link?.peerLink?.notify("forget", JsonObject(emptyMap()))
        val saved = save()
        endSession(id, "forgotten")
        publish()
        return saved
    }

    private fun endSession(id: String, reason: String) {
        val session = sessions.remove(id) ?: return
        session.link?.let {
            it.peerLink.close(1000, reason)
            lose(session, it)
        }
        session.job.cancel()
    }

    private object ServesNothing : PeerLink.Handler {
        override fun onEvent(name: String, data: JsonElement, size: Int) = Unit
        override suspend fun onRequest(method: String, params: JsonElement) =
            throw LinkException("unknownMethod", "A phone serves nothing.")
    }
}

/** A peer as it may be used, or null: what was saved is checked as if somebody else wrote it. */
private fun cleaned(peer: Peer): Peer? {
    if (!peer.id.isHex32() || !peer.key.isHex32()) return null
    val dialled = peer.port in 1..65535 && peer.address.isNotEmpty() && isAddress(peer.address)
    return peer.copy(
        name = peer.name.take(MAX_NAME),
        kind = if (peer.kind == "host") "host" else "desktop",
        address = if (dialled) peer.address else "",
        port = if (dialled) peer.port else 0,
    )
}

private fun label(peer: Peer) = peer.name.ifEmpty { peer.id.take(8) }

private fun JsonElement?.number(key: String): Double? =
    ((this as? JsonObject)?.get(key) as? JsonPrimitive)?.doubleOrNull

private fun unproven() = LinkException("pairUnproven", "The computer that answered did not prove it knows the pairing code.")
private fun otherKey() = LinkException("wrongNode", "A computer with that id is paired under another key; forget it first.")
