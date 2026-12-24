package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/** The client against the real JS nodes, on loopback. Skipped where there is no AgentDeck checkout (NodeHost). */
class InteropTest {
    private lateinit var host: NodeHost
    private val phones = CopyOnWriteArrayList<Phone>()
    private val closeables = CopyOnWriteArrayList<AutoCloseable>()

    private inner class Phone(val identity: Identity = Identity.generate(), peers: List<Peer> = emptyList()) {
        @Volatile
        var saved: List<Peer>? = null
        val log = CopyOnWriteArrayList<String>()
        val client = createMeshClient(identity, peers, "Test phone", "0.0.1", { saved = it }, { log += it })

        init {
            phones += this
        }

        fun node(id: String) = client.nodes.value.find { it.id == id }

        suspend fun untilNodes(ms: Long = 15_000, test: (List<Node>) -> Boolean) = withTimeout(ms) { client.nodes.first(test) }
        suspend fun untilOnline(vararg nodes: NodeHost.Started, ms: Long = 15_000) =
            untilNodes(ms) { list -> nodes.all { n -> list.any { it.id == n.id && it.online } } }
        suspend fun untilOffline(node: NodeHost.Started) = untilNodes { list -> list.any { it.id == node.id && !it.online } }
    }

    @Before
    fun open() {
        host = NodeHost()
    }

    @After
    fun close() {
        phones.forEach { it.client.stop() }
        closeables.forEach { it.close() }
        if (::host.isInitialized) host.close()
    }

    private fun params(vararg pairs: Pair<String, Any>) = JsonObject(
        pairs.associate { (k, v) -> k to if (v is Number) JsonPrimitive(v) else JsonPrimitive(v as String) },
    )

    private fun test(block: suspend CoroutineScope.() -> Unit) = runBlocking(Dispatchers.Default) { withTimeout(90_000, block) }

    @Test
    fun `direct pairing by code, calls, errors and events`() = test {
        val a = host.start("Alder")
        val phone = Phone()
        phone.client.start()
        assertCode("wrongCode") { phone.client.pairDirect("127.0.0.1", a.port, "0000000") }
        assertCode("pairLater") { phone.client.pairDirect("127.0.0.1", a.port, host.code(a)) }
        assertEquals(emptyList<Node>(), phone.client.nodes.value)
        delay(1_100)
        val peer = phone.client.pairDirect(" 127.0.0.1 ", a.port, host.code(a))
        assertEquals(listOf(a.id, a.key, "Alder", "desktop", "127.0.0.1", a.port), listOf(peer.id, peer.key, peer.name, peer.kind, peer.address, peer.port))
        assertEquals(listOf(peer), phone.saved)
        phone.untilOnline(a)
        assertEquals(Node(a.id, "Alder", "desktop", true, "", "", direct = true, relayOnly = false, outdated = false), phone.node(a.id))

        val answer = phone.client.call(a.id, "echo", params("x" to 3))
        assertEquals(params("x" to 3), (answer as JsonObject)["params"])
        assertEquals(phone.identity.id, answer.getValue("peer").text("id"))
        assertEquals("mobile", answer.getValue("peer").text("kind"))
        assertCode("voiceBusy") { phone.client.call(a.id, "fail") }
        assertCode("unknownMethod") { phone.client.call(a.id, "nothing.such") }
        assertCode("timeout") { phone.client.call(a.id, "never", timeoutMs = 200) }
        assertCode("offline") { phone.client.call("ab".repeat(32), "echo") }
        assertEquals("unknownMethod", (host.command("callPhone", "name" to a.name, "id" to phone.identity.id, "method" to "sessions.list") as JsonPrimitive).content)

        val event = async(start = CoroutineStart.UNDISPATCHED) { phone.client.events.first { it.name == "live" } }
        host.command("notify", "name" to a.name, "id" to phone.identity.id, "event" to "live", "data" to params("n" to 1))
        assertEquals(LinkEvent(a.id, "live", params("n" to 1)), event.await())

        host.command("rename", "name" to a.name, "to" to "Alder two")
        phone.untilNodes { it.single().name == "Alder two" }
        withTimeout(2_000) { while (phone.saved?.single()?.name != "Alder two") delay(10) }

        // Restarted with what it saved, it links by itself.
        phone.client.stop()
        phone.untilOffline(a)
        val again = Phone(phone.identity, checkNotNull(phone.saved))
        again.client.start()
        again.untilOnline(a)
        // No key and no code ever got into the log.
        val lines = (phone.log + again.log).joinToString("\n")
        assertFalse(phone.identity.privateKeyHex in lines)
        assertTrue(lines.lines().none { Regex("[0-9a-f]{64}").containsMatchIn(it) })
    }

    @Test
    fun `pairing by payload through a relay, large messages and order under load in the tunnel`() = test {
        val r = host.start("Relay", relayOnly = true)
        val a = host.start("Birch")
        val b = host.start("Cedar")
        host.join(a, r)
        host.join(b, r)
        val phone = Phone()
        phone.client.start()
        val payload = host.payload(r, a, b)
        assertEquals(listOf(r.id, a.id, b.id), phone.client.pairAll(payload).map { it.id })
        phone.untilOnline(r, a, b)
        assertEquals(Node(a.id, "Birch", "desktop", true, "", r.id, direct = false, relayOnly = false, outdated = false), phone.node(a.id))
        assertTrue(phone.node(r.id)!!.relayOnly)
        assertCode("relayOnly") { phone.client.call(r.id, "sessions.list") }
        // Everything is linked already: the same code again is fine, although its invites are used.
        assertEquals(3, phone.client.pairAll(payload).size)

        exchange(phone, a)
        exchange(phone, b)
        largeMessages(phone, a)
    }

    @Test
    fun `large messages and order under load on a direct link`() = test {
        val a = host.start("Dogwood")
        val phone = Phone()
        phone.client.start()
        assertEquals(a.id, phone.client.pairAll(host.payload(null, a)).single().id)
        phone.untilOnline(a)
        exchange(phone, a)
        largeMessages(phone, a)
        val times = List(200) { System.nanoTime().also { phone.client.call(a.id, "echo") }.let { (System.nanoTime() - it) / 1_000 } }.sorted()
        println("direct call round trip on loopback: median ${times[100]} us, p95 ${times[190]} us")
    }

    /** Events around an answer stay in order, and calls made one after another arrive in that order. */
    private suspend fun CoroutineScope.exchange(phone: Phone, node: NodeHost.Started) {
        val count = 4_000
        val all = async(start = CoroutineStart.UNDISPATCHED) { phone.client.events.filter { it.node == node.id && it.name == "voice" }.take(count).toList() }
        for (from in 0 until count step 1_000) phone.client.call(node.id, "burst", params("from" to from, "count" to 1_000, "pad" to 300))
        assertEquals((0 until count).toList(), withTimeout(20_000) { all.await() }.map { it.data.text("seq").toInt() })
        // Started one after another on one thread, so they are sent in that order, without waiting for answers.
        runBlocking { (0 until 500).map { n -> async { phone.client.call(node.id, "note", params("n" to n)) } }.awaitAll() }
        assertEquals((0 until 500).toList(), (phone.client.call(node.id, "seen") as JsonArray).map { it.jsonPrimitive.content.toInt() })
    }

    private suspend fun largeMessages(phone: Phone, node: NodeHost.Started) {
        val size = 5 * 1024 * 1024
        assertEquals(size, phone.client.call(node.id, "big", params("size" to size), 30_000).jsonPrimitive.content.length)
        assertEquals("$size", phone.client.call(node.id, "size", params("text" to "y".repeat(size)), 30_000).jsonPrimitive.content)
    }

    @Test
    fun `invites are used once, and another key or computer is refused`() = test {
        val a = host.start("Elm")
        val b = host.start("Fir")
        val phone = Phone()
        phone.client.start()
        assertCode("wrongKey") { phone.client.pairAll(host.payload(null, a, wrongKey = true)) }
        val payload = host.payload(null, a)
        phone.client.pairAll(payload)
        assertCode("inviteExpired") { Phone().client.pairAll(payload) } // needs no start: nothing goes through a hub
        assertCode("invalidData") { phone.client.pairAll("AGENTDECK-PAIR:2:AA") }
        assertCode("invalidData") { phone.client.pairDirect("192.0.2.1/path", 1, "123456") }
        val free = ServerSocket(0).use { it.localPort }
        assertCode("unreachable") { phone.client.pairDirect("127.0.0.1", free, "123456") }

        // What is saved says A, but B answers at that address: no link, whoever is behind it.
        val other = Phone(phone.identity, phone.saved!!.map { it.copy(port = b.port) })
        other.client.start()
        other.untilNodes { it.single().error == "wrongNode" }
        assertEquals(0, host.peers(b).size)
        // The right key under another id: the node's own word does not match.
        val renamed = Phone(phone.identity, phone.saved!!.map { it.copy(id = b.id) })
        renamed.client.start()
        renamed.untilNodes { it.single().error == "wrongNode" }
        // An id paired under another key is not replaced.
        val fresh = Phone(Identity.generate(), phone.saved!!.map { it.copy(key = b.key) })
        assertCode("wrongNode") { fresh.client.pairAll(host.payload(null, a)) }
        assertCode("wrongNode") { delay(1_100); fresh.client.pairDirect("127.0.0.1", a.port, host.code(a)) }
    }

    @Test
    fun `comes back after the relay restarts, and pause holds it`() = test {
        val r = host.start("Relay", relayOnly = true)
        val a = host.start("Gorse")
        host.join(a, r)
        val phone = Phone()
        phone.client.start()
        phone.client.pairAll(host.payload(r, a))
        phone.untilOnline(r, a)
        val waiting = async(start = CoroutineStart.UNDISPATCHED) { runCatching { phone.client.call(a.id, "never", timeoutMs = 30_000) }.exceptionOrNull() }
        host.stop(r)
        assertEquals("closed", (waiting.await() as LinkException).code)
        phone.untilNodes { list -> list.none { it.online } }
        phone.untilNodes { list -> list.first { it.id == r.id }.error == "unreachable" }
        host.start(r.name, relayOnly = true, port = r.port)
        val from = System.nanoTime()
        phone.client.retryNow()
        phone.untilOnline(r, ms = 2_000)
        println("relay linked ${(System.nanoTime() - from) / 1_000_000} ms after retryNow")
        phone.untilOnline(r, a, ms = 45_000) // the computer comes back to the relay on its own backoff
        phone.client.call(a.id, "echo")

        phone.client.pause()
        host.stop(a)
        phone.untilOffline(a)
        host.start(a.name)
        delay(3_000)
        assertFalse(phone.node(a.id)!!.online)
        phone.client.resume()
        phone.untilOnline(a, ms = 45_000)
    }

    @Test
    fun `forgotten from either side`() = test {
        val r = host.start("Relay", relayOnly = true)
        val a = host.start("Hazel")
        val b = host.start("Ivy")
        host.join(a, r)
        host.join(b, r)
        val phone = Phone()
        phone.client.start()
        phone.client.pairAll(host.payload(r, a, b))
        phone.untilOnline(r, a, b)
        val before = checkNotNull(phone.saved)

        // From the phone, through the tunnel: the computer hears it.
        phone.client.forget(a.id)
        assertEquals(setOf(r.id, b.id), phone.saved!!.map { it.id }.toSet())
        assertTrue(phone.client.nodes.value.none { it.id == a.id })
        withTimeout(5_000) { while (host.peers(a).any { it.text("id") == phone.identity.id }) delay(20) }

        // From a computer: the phone hears it.
        host.command("forget", "name" to b.name, "id" to phone.identity.id)
        phone.untilNodes { list -> list.map { it.id } == listOf(r.id) }
        phone.client.stop()

        // A phone that missed it, with its old list: refused.
        val stale = Phone(phone.identity, before)
        stale.client.start()
        stale.untilNodes { list -> list.count { it.error == "unpaired" } == 2 }
        // The relay forgets it while it is away: dropped, and the rest say there is no way left.
        stale.client.stop()
        stale.untilOffline(r)
        host.command("forget", "name" to r.name, "id" to phone.identity.id)
        stale.client.start()
        stale.untilNodes { list -> list.size == 2 && list.all { it.error == "noHub" } }
        stale.client.forget(a.id)
        stale.client.forget(b.id)
        stale.client.forget("cd".repeat(32))
        assertEquals(emptyList<Peer>(), stale.saved)
    }

    /** Passes bytes on until it is frozen: then the connections it has go silent, as when a phone changes networks. */
    private inner class Freezer(private val target: Int) {
        private val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress()).also { closeables += it }
        val port = server.localPort

        @Volatile
        private var generation = 0

        init {
            thread(isDaemon = true) {
                runCatching {
                    while (true) {
                        val near = server.accept()
                        val far = Socket(InetAddress.getLoopbackAddress(), target)
                        closeables += near
                        closeables += far
                        val mine = generation
                        for ((from, to) in listOf(near to far, far to near)) thread(isDaemon = true) {
                            runCatching {
                                val buffer = ByteArray(65536)
                                while (true) {
                                    val n = from.getInputStream().read(buffer)
                                    if (n < 0) break
                                    if (mine == generation) to.getOutputStream().run { write(buffer, 0, n); flush() }
                                }
                            }
                            if (mine == generation) runCatching { to.close() }
                        }
                    }
                }
            }
        }

        fun freeze() {
            generation++
        }
    }

    @Test
    fun `a dead link is found and made again, a live one stays`() = test {
        val a = host.start("Juniper")
        val freezer = Freezer(a.port)
        val phone = Phone()
        phone.client.start()
        phone.client.pairDirect("127.0.0.1", freezer.port, host.code(a))
        phone.untilOnline(a)
        phone.client.retryNow()
        delay(3_500)
        assertEquals(1, phone.log.count { it.startsWith("link up") })

        freezer.freeze()
        var from = System.nanoTime()
        phone.client.retryNow()
        phone.untilOffline(a)
        phone.untilOnline(a)
        println("a dead link was replaced ${(System.nanoTime() - from) / 1_000_000} ms after retryNow")
        phone.client.call(a.id, "echo", timeoutMs = 2_000)

        freezer.freeze()
        from = System.nanoTime()
        phone.client.retryNow(drop = listOf(a.id))
        phone.untilOffline(a)
        phone.untilOnline(a, ms = 2_000)
        println("a dropped link was replaced in ${(System.nanoTime() - from) / 1_000_000} ms")
        phone.client.call(a.id, "echo", timeoutMs = 2_000)
    }

    @Test
    fun `a slow collector holds nothing up and loses no voice event`() = test {
        val a = host.start("Larch")
        val phone = Phone()
        phone.client.start()
        phone.client.pairAll(host.payload(null, a))
        phone.untilOnline(a)
        val count = 5_000
        val seen = async(start = CoroutineStart.UNDISPATCHED) {
            var first = true
            phone.client.events.filter { it.name == "voice" }.take(count).toList(object : ArrayList<LinkEvent>() {
                override fun add(element: LinkEvent): Boolean {
                    if (first) Thread.sleep(1_500) // a stalled collector
                    first = false
                    return super.add(element)
                }
            })
        }
        phone.client.call(a.id, "burst", params("from" to 0, "count" to count))
        val from = System.nanoTime()
        phone.client.call(a.id, "echo")
        assertTrue("a call waited for the collector", System.nanoTime() - from < 1_000_000_000)
        assertFalse(seen.isCompleted)
        assertEquals((0 until count).toList(), seen.await().map { it.data.text("seq").toInt() })
        assertTrue(phone.node(a.id)!!.online)
    }

    /** Takes connections and never says a word, as an address on a network the phone left. */
    private inner class Silent {
        val accepted = CopyOnWriteArrayList<Long>()
        private val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress()).also { closeables += it }
        val port = server.localPort

        init {
            thread(isDaemon = true) {
                runCatching { while (true) server.accept().also { closeables += it; accepted += System.nanoTime() } }
            }
        }
    }

    @Test
    fun `a try that hangs is given up after retryNow, and the relay is used when the direct way is silent`() = test {
        val silent = Silent()
        val lone = Phone(peers = listOf(Peer("ab".repeat(32), "cd".repeat(32), "Gone", "desktop", "127.0.0.1", silent.port)))
        lone.client.start()
        withTimeout(2_000) { while (silent.accepted.isEmpty()) delay(10) }
        lone.client.retryNow()
        withTimeout(5_000) { while (silent.accepted.size < 2) delay(10) }
        lone.client.stop()

        val r = host.start("Relay", relayOnly = true)
        val a = host.start("Maple")
        host.join(a, r)
        val phone = Phone()
        phone.client.start()
        phone.client.pairAll(host.payload(r, a))
        phone.client.stop()
        val moved = Phone(phone.identity, phone.saved!!.map { if (it.id == a.id) it.copy(address = "127.0.0.1", port = silent.port) else it })
        moved.client.start()
        moved.untilOnline(r, a)
        assertEquals(r.id, moved.node(a.id)!!.via)
        assertEquals("""{"x":1}""", (moved.client.call(a.id, "echo", params("x" to 1)) as JsonObject)["params"].toString())
    }

    /** The way to a computer on one network. gone: connections stay open and carry nothing, as when the phone left it. */
    private inner class Cable(private val to: Int) {
        @Volatile var gone = false
        private val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress()).also { closeables += it }
        val port = server.localPort

        private fun pump(from: Socket, into: Socket) = thread(isDaemon = true) {
            val buffer = ByteArray(65536)
            runCatching { while (true) { val n = from.getInputStream().read(buffer); if (n < 0) break; if (!gone) into.getOutputStream().write(buffer, 0, n) } }
            runCatching { from.close(); into.close() }
        }

        init {
            thread(isDaemon = true) {
                runCatching {
                    while (true) {
                        val a = server.accept().also { closeables += it }
                        if (gone) continue
                        val b = Socket(InetAddress.getLoopbackAddress(), to).also { closeables += it }
                        pump(a, b)
                        pump(b, a)
                    }
                }
            }
        }
    }

    // What a watch is outside (docs/DESIGN.md 6): the direct way at home, the relay on the move, home again.
    @Test
    fun `out of the house and back during a watch, the computer's word arrives by whatever way there is`() = test {
        val r = host.start("Relay", relayOnly = true)
        val a = host.start("Rowan")
        host.join(a, r)
        val first = Phone()
        first.client.start()
        first.client.pairAll(host.payload(r, a))
        first.client.stop()
        val home = Cable(a.port)
        val phone = Phone(first.identity, first.saved!!.map { if (it.id == a.id) it.copy(address = "127.0.0.1", port = home.port) else it })
        phone.client.start()
        phone.untilNodes { list -> list.any { it.id == a.id && it.online && it.direct } }
        suspend fun word(n: Int) {
            val event = async(start = CoroutineStart.UNDISPATCHED) { phone.client.events.first { it.name == "voice-watch" } }
            host.command("notify", "name" to a.name, "id" to phone.identity.id, "event" to "voice-watch", "data" to params("seq" to n))
            assertEquals(LinkEvent(a.id, "voice-watch", params("seq" to n)), withTimeout(5_000) { event.await() })
        }
        word(1)

        home.gone = true
        val left = System.nanoTime()
        phone.client.retryNow(listOf(r.id, a.id)) // what the app does when Android says that the network changed
        phone.untilNodes { list -> list.any { it.id == a.id && it.online && it.via == r.id } }
        println("by the relay ${(System.nanoTime() - left) / 1_000_000} ms after the network changed")
        word(2)

        home.gone = false
        phone.client.retryNow(listOf(r.id, a.id))
        phone.untilNodes(ms = 45_000) { list -> list.any { it.id == a.id && it.online && it.direct } }
        word(3)
    }

    /** Answers the WebSocket upgrade and then writes what it is given, over and over. */
    private fun rogue(extension: Boolean = false, head: ByteArray, body: ByteArray): Int {
        val server = ServerSocket(0, 50, InetAddress.getLoopbackAddress()).also { closeables += it }
        thread(isDaemon = true) {
            runCatching {
                while (true) server.accept().use { socket ->
                    val lines = generateSequence(socket.getInputStream().bufferedReader()::readLine).takeWhile { it.isNotEmpty() }.toList()
                    assertTrue(lines.none { it.startsWith("Sec-WebSocket-Extensions", ignoreCase = true) })
                    val key = lines.first { it.startsWith("Sec-WebSocket-Key", ignoreCase = true) }.substringAfter(": ")
                    val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest("${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11".toByteArray()))
                    val out = socket.getOutputStream()
                    val extra = if (extension) "Sec-WebSocket-Extensions: permessage-deflate\r\n" else ""
                    out.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n$extra\r\n".toByteArray())
                    out.write(head)
                    runCatching { repeat(20_000) { out.write(body) } }
                    // Closed with something unread, the socket is reset, and what was just written may never be seen.
                    runCatching {
                        socket.shutdownOutput()
                        socket.soTimeout = 3_000
                        while (socket.getInputStream().read() >= 0) Unit
                    }
                }
            }
        }
        return server.localPort
    }

    @Test
    fun `whoever answers cannot make the phone hold a huge message, nor compress one`() = test {
        val phone = Phone()
        // A binary frame of 2^40 bytes: cut off long before the handshake's own ten seconds.
        val huge = byteArrayOf(0x82.toByte(), 127, 0, 0, 1, 0, 0, 0, 0, 0)
        withTimeout(5_000) { assertCode("closed") { phone.client.pairDirect("127.0.0.1", rogue(head = huge, body = ByteArray(65536)), "123456") } }
        // A message over the limit, a text message, a wrong handshake answer, an extension.
        val tooBig = byteArrayOf(0x82.toByte(), 127, 0, 0, 0, 0, 0, 1, 0, 0) + ByteArray(65536)
        assertCode("closed") { phone.client.pairDirect("127.0.0.1", rogue(head = tooBig, body = ByteArray(0)), "123456") }
        assertCode("closed") { phone.client.pairDirect("127.0.0.1", rogue(head = byteArrayOf(0x81.toByte(), 1, 0x41), body = ByteArray(0)), "123456") }
        assertCode("handshake") { phone.client.pairDirect("127.0.0.1", rogue(head = byteArrayOf(0x82.toByte(), 96) + ByteArray(96), body = ByteArray(0)), "123456") }
        assertCode("unreachable") { phone.client.pairDirect("127.0.0.1", rogue(extension = true, head = ByteArray(0), body = ByteArray(0)), "123456") }
        assertEquals(emptyList<Node>(), phone.client.nodes.value)
    }
}
