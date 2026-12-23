package com.mitrevstudio.agentdeck.voice.link

import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What scripts/test-noise.js pins for the JS side, for this one. */
class NoiseTest {
    private class Pair(prologueB: String = "test") {
        val a = KeyPair.generate()
        val b = KeyPair.generate()
        val initiator = NoiseHandshake(true, a, "test".toByteArray())
        val responder = NoiseHandshake(false, b, prologueB.toByteArray())

        fun finish(): Pair = apply {
            responder.readMessage(initiator.writeMessage())
            initiator.readMessage(responder.writeMessage())
            responder.readMessage(initiator.writeMessage())
        }
    }

    private fun refused(block: () -> Unit) = assertThrows(NoiseException::class.java) { block() }
    private fun ByteArray.flipped(at: Int) = copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() }

    @Test
    fun `published vectors of cacophony and snow`() {
        var checked = 0
        for (v in resource("noise-xx.json").list("vectors")) {
            fun end(initiator: Boolean, side: String) = NoiseHandshake(
                initiator,
                KeyPair(v.text("${side}_static").hexToBytes()),
                v.text("${side}_prologue").hexToBytes(),
                KeyPair(v.text("${side}_ephemeral").hexToBytes()),
            )
            val init = end(true, "init")
            val resp = end(false, "resp")
            var ends: kotlin.Pair<TransportCiphers, TransportCiphers>? = null
            v.list("messages").forEachIndexed { i, m ->
                val payload = m.text("payload").hexToBytes()
                val fromInit = i % 2 == 0
                if (i < 3) {
                    val (w, r) = if (fromInit) init to resp else resp to init
                    val sent = w.writeMessage(payload)
                    assertEquals(m.text("ciphertext"), sent.toHex())
                    assertArrayEquals(payload, r.readMessage(sent))
                    if (i == 2) {
                        (v as kotlinx.serialization.json.JsonObject)["handshake_hash"]?.let { assertEquals(it.jsonPrimitive.content, init.hash!!.toHex()) }
                        assertArrayEquals(init.hash, resp.hash)
                        ends = init.split() to resp.split()
                    }
                } else {
                    val (w, r) = checkNotNull(ends).let { if (fromInit) it else it.second to it.first }
                    val sent = w.send.encrypt(payload)
                    assertEquals(m.text("ciphertext"), sent.toHex())
                    assertArrayEquals(payload, r.receive.decrypt(sent))
                }
                checked++
            }
        }
        assertEquals(11, checked)
    }

    @Test
    fun `keys and ids are those of the JS side`() {
        for (v in resource("vectors.json").list("identities")) {
            val pair = KeyPair(v.text("privateKey").hexToBytes())
            assertEquals(v.text("publicKey"), pair.publicKey.toHex())
            assertEquals(v.text("id"), nodeIdOf(pair.publicKey))
        }
        val identity = Identity.generate()
        assertFalse(identity.privateKeyHex in identity.toString())
        assertThrows(IllegalArgumentException::class.java) { identity.copy(publicKeyHex = Identity.generate().publicKeyHex).keyPair() }
    }

    @Test
    fun `random keys, both ways, a new nonce each time`() {
        val p = Pair()
        assertNull(p.initiator.hash)
        refused { Pair().initiator.split() }
        p.finish()
        assertArrayEquals(p.b.publicKey, p.initiator.remoteStatic)
        assertArrayEquals(p.a.publicKey, p.responder.remoteStatic)
        assertArrayEquals(p.initiator.hash, p.responder.hash)
        val i = p.initiator.split()
        val r = p.responder.split()
        refused { p.initiator.split() }
        val text = "same text".toByteArray()
        val first = i.send.encrypt(text)
        val second = i.send.encrypt(text)
        assertNotEquals(first.toHex(), second.toHex())
        assertArrayEquals(text, r.receive.decrypt(first))
        assertArrayEquals(text, r.receive.decrypt(second))
        assertArrayEquals(text, i.receive.decrypt(r.send.encrypt(text)))
        assertEquals(0, i.receive.decrypt(r.send.encrypt(ByteArray(0))).size)
        refused { i.receive.decrypt(i.send.encrypt(text)) }
    }

    @Test
    fun `a broken handshake message is refused for good`() {
        for (at in listOf(40, 82)) {
            val p = Pair()
            p.responder.readMessage(p.initiator.writeMessage())
            val message = p.responder.writeMessage("pay".toByteArray())
            refused { p.initiator.readMessage(message.flipped(at)) }
            refused { p.initiator.readMessage(message) }
            refused { p.initiator.writeMessage() }
            assertFalse(p.initiator.done)
            assertNull(p.initiator.remoteStatic)
        }
        Pair().run {
            responder.readMessage(initiator.writeMessage().flipped(5))
            refused { initiator.readMessage(responder.writeMessage()) }
        }
        Pair().run {
            responder.readMessage(initiator.writeMessage())
            initiator.readMessage(responder.writeMessage())
            refused { responder.readMessage(initiator.writeMessage().flipped(10)) }
            refused { responder.split() }
        }
        Pair().run { refused { responder.readMessage(initiator.writeMessage().copyOf(31)) } }
        Pair(prologueB = "other").run {
            responder.readMessage(initiator.writeMessage())
            refused { initiator.readMessage(responder.writeMessage()) }
        }
    }

    @Test
    fun `a low-order key is refused`() {
        for (point in listOf(ByteArray(32), ByteArray(32).also { it[0] = 1 })) Pair().run {
            responder.readMessage(point)
            refused { responder.writeMessage() }
        }
    }

    @Test
    fun `out of turn and too long`() {
        refused { Pair().initiator.readMessage(ByteArray(32)) }
        refused { Pair().responder.writeMessage() }
        Pair().run { initiator.writeMessage(); refused { initiator.writeMessage() } }
        refused { Pair().initiator.writeMessage(ByteArray(NOISE_MAX_MESSAGE - 31)) }
        assertEquals(NOISE_MAX_MESSAGE, Pair().initiator.writeMessage(ByteArray(NOISE_MAX_MESSAGE - 32)).size)
        refused { Pair().responder.readMessage(ByteArray(NOISE_MAX_MESSAGE + 1)) }
        val p = Pair().finish()
        val i = p.initiator.split()
        val r = p.responder.split()
        val largest = i.send.encrypt(ByteArray(NOISE_MAX_PLAINTEXT))
        assertEquals(NOISE_MAX_MESSAGE, largest.size)
        assertEquals(NOISE_MAX_PLAINTEXT, r.receive.decrypt(largest).size)
        refused { i.send.encrypt(ByteArray(NOISE_MAX_PLAINTEXT + 1)) }
        refused { i.send.encrypt(ByteArray(1)) }
        refused { r.receive.decrypt(ByteArray(NOISE_MAX_MESSAGE + 1)) }
    }

    @Test
    fun `tampered, truncated, replayed and reordered transport messages`() {
        fun link() = Pair().finish().run { initiator.split().send to responder.split().receive }
        val breakers = listOf<(ByteArray) -> ByteArray>({ it.flipped(3) }, { it.copyOf(it.size - 1) }, { it.copyOf(15) })
        for (breakIt in breakers) {
            val (send, receive) = link()
            val message = send.encrypt("words".toByteArray())
            refused { receive.decrypt(breakIt(message)) }
            refused { receive.decrypt(message) }
        }
        link().let { (send, receive) ->
            send.encrypt(ByteArray(1))
            refused { receive.decrypt(send.encrypt(ByteArray(1))) }
        }
        link().let { (send, receive) ->
            val message = send.encrypt(ByteArray(1))
            receive.decrypt(message)
            refused { receive.decrypt(message) }
        }
    }

    @Test
    fun `the counter is unsigned and never wraps`() {
        val key = ByteArray(32) { 7 }
        val send = TransportCipher(key.copyOf(), firstNonce = -2)
        val receive = TransportCipher(key.copyOf(), firstNonce = -2)
        assertTrue(receive.decrypt(send.encrypt(ByteArray(3))).size == 3)
        refused { send.encrypt(ByteArray(3)) }
    }
}
