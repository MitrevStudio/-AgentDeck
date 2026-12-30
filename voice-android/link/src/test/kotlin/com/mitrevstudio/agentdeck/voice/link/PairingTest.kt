package com.mitrevstudio.agentdeck.voice.link

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigInteger

/** ristretto255 against RFC 9496 and @noble/curves, the pairing proof and the pairing code against the JS side. */
class PairingTest {
    private val vectors = resource("vectors.json")
    private val rfc = resource("rfc9496.json")
    private val order = BigInteger.ONE.shiftLeft(252) + BigInteger("27742317777372353535851937790883648493")

    private fun point(hex: String) = checkNotNull(RistrettoPoint.fromBytes(hex.hexToBytes()))
    private fun scalar(n: BigInteger) = ByteArray(32) { i -> n.shiftRight(8 * i).toByte() }
    private fun scalar(n: Long) = scalar(BigInteger.valueOf(n))

    @Test
    fun `RFC 9496 multiples of the generator`() {
        val multiples = rfc.list("multiples").map { it.jsonPrimitive.content }
        val generator = point(multiples[1])
        var sum = RistrettoPoint.IDENTITY
        multiples.forEachIndexed { i, encoding ->
            assertEquals(encoding, sum.toBytes().toHex())
            assertEquals(encoding, (generator * scalar(i.toLong())).toBytes().toHex())
            assertEquals(encoding, point(encoding).toBytes().toHex())
            sum += generator
        }
        assertEquals(multiples[0], (generator * scalar(order)).toBytes().toHex())
        assertEquals(multiples[1], (generator * scalar(order + BigInteger.ONE)).toBytes().toHex())
    }

    @Test
    fun `RFC 9496 invalid encodings and hashing`() {
        for (bad in rfc.list("invalid")) assertNull(bad.toString(), RistrettoPoint.fromBytes(bad.jsonPrimitive.content.hexToBytes()))
        assertNull(RistrettoPoint.fromBytes(ByteArray(31)))
        for (pair in rfc.list("uniform")) {
            val (input, output) = pair.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(output, RistrettoPoint.fromUniformBytes(input.hexToBytes()).toBytes().toHex())
        }
    }

    @Test
    fun `the same points as noble`() {
        val generator = point(rfc.list("multiples")[1].jsonPrimitive.content)
        for (v in vectors.list("uniform")) {
            val p = RistrettoPoint.fromUniformBytes(v.text("input").hexToBytes())
            assertEquals(v.text("point"), p.toBytes().toHex())
            assertEquals(v.text("product"), (p * v.text("scalar").hexToBytes()).toBytes().toHex())
            assertEquals(v.text("product"), (point(v.text("point")) * v.text("scalar").hexToBytes()).toBytes().toHex())
            assertEquals(v.text("sum"), (p + generator).toBytes().toHex())
        }
        for (v in vectors.list("decodable")) {
            assertEquals(v.text("encoding"), v.text("valid").toBoolean(), RistrettoPoint.fromBytes(v.text("encoding").hexToBytes()) != null)
        }
    }

    @Test
    fun `random scalars are in range and differ`() {
        val all = List(50) { RistrettoPoint.randomScalar() }
        assertTrue(all.all { it[31] in 0..15 })
        assertEquals(50, all.map { it.toHex() }.toSet().size)
    }

    /** The scalar the JS side makes of 64 random bytes. */
    private fun jsScalar(random: String) = scalar(BigInteger(random, 16).mod(order))

    @Test
    fun `the proof is the one of the JS side, in both roles`() {
        for (v in vectors.list("proofs")) {
            fun side(initiator: Boolean) = PairProof(
                v.text("code"), v.text("initiator"), v.text("responder"), v.text("binding"), initiator,
                jsScalar(v.text(if (initiator) "initiatorRandom" else "responderRandom")),
            )
            assertEquals(v.text("normalized"), normalizeCode(v.text("code")))
            assertEquals(v.text("inviteTag"), inviteTag(v.text("code")))
            val a = side(true)
            val b = side(false)
            assertEquals(v.text("initiatorShare"), a.share)
            assertEquals(v.text("responderShare"), b.share)
            val ofA = checkNotNull(a.finish(b.share))
            val ofB = checkNotNull(b.finish(a.share))
            assertEquals(v.text("initiatorProof"), ofA.own)
            assertEquals(v.text("responderProof"), ofB.own)
            assertEquals(ofA.own, ofB.expected)
            assertEquals(ofB.own, ofA.expected)
        }
    }

    @Test
    fun `another code, key or handshake gives another proof, and a bad share none`() {
        val v = vectors.list("proofs")[0]
        fun side(initiator: Boolean, code: String = "123456", key: String = v.text("initiator"), binding: String = v.text("binding")) =
            PairProof(code, key, v.text("responder"), binding, initiator)
        fun agree(a: PairProof, b: PairProof) = sameProof(a.finish(b.share)!!.own, b.finish(a.share)!!.expected)
        assertTrue(agree(side(true), side(false)))
        assertFalse(agree(side(true), side(false, code = "123457")))
        assertFalse(agree(side(true), side(false, key = "ab".repeat(32))))
        assertFalse(agree(side(true), side(false, binding = "cd".repeat(32))))
        for (bad in listOf(null, "", "00".repeat(32), "01" + "00".repeat(31), "zz".repeat(32), side(false).share.uppercase() + "0")) {
            assertNull(side(true).finish(bad))
        }
        assertFalse(sameProof(null, "00"))
    }

    @Test
    fun `pairing codes made by the JS side`() {
        for (v in vectors.list("payloads")) {
            val text = v.text("text")
            val payload = v.jsonObject.getValue("payload").jsonObject
            val pasted = "  " + text.lowercase().chunked(40).joinToString("\r\n ") + "\n"
            for (decoded in listOf(PairPayload.decode(text), PairPayload.decode(pasted))) {
                val relay = payload.getValue("r")
                if (relay is JsonNull) assertNull(decoded.relay) else assertEntry(relay.jsonObject, "host", decoded.relay)
                assertEquals(payload.list("n").size, decoded.computers.size)
                payload.list("n").zip(decoded.computers).forEach { (x, entry) -> assertEntry(x.jsonObject, x.text("t"), entry) }
            }
        }
    }

    private fun assertEntry(expected: JsonObject, kind: String, entry: PairPayload.Entry?) {
        assertNotNull(entry)
        assertEquals(
            listOf(expected.text("id"), expected.text("k"), expected.text("c"), expected.text("n"), kind, expected["a"]?.jsonPrimitive?.content ?: "", expected["p"]?.jsonPrimitive?.content ?: "0"),
            listOf(entry!!.id, entry.key, entry.invite, entry.name, entry.kind, entry.address, entry.port.toString()),
        )
    }

    // An independent writer of the layout that checks nothing.
    private class Raw(
        val id: Int, val key: Int = id + 100, val invite: ByteArray = ByteArray(17), val name: ByteArray = "Desk".toByteArray(),
        val kind: Int = 0, val address: String? = null, val port: Int = 7421,
    ) {
        fun node() = ByteArray(32) { id.toByte() } + ByteArray(32) { key.toByte() } + invite + name.size.toByte() + name
        fun place() = address?.let { byteArrayOf(it.length.toByte()) + it.toByteArray(Charsets.ISO_8859_1) + (port shr 8).toByte() + port.toByte() } ?: ByteArray(0)
    }

    private fun pack(relay: Raw?, computers: List<Raw>, flags: Int = if (relay != null) 1 else 0, count: Int = computers.size, tail: ByteArray = ByteArray(0)): String {
        var bytes = byteArrayOf(flags.toByte(), count.toByte())
        relay?.let { bytes += it.node() + it.place() }
        for (c in computers) bytes += c.node() + c.kind.toByte() + c.place()
        val bits = (bytes + tail).joinToString("") { (it.toInt() and 255).toString(2).padStart(8, '0') }
        return "AGENTDECK-PAIR:2:" + bits.chunked(5).joinToString("") { "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[it.padEnd(5, '0').toInt(2)].toString() }
    }

    @Test
    fun `malformed pairing codes are refused`() {
        val relay = Raw(1, address = "192.0.2.10")
        val desk = Raw(2)
        val good = pack(relay, listOf(desk))
        assertEquals(1, PairPayload.decode(good).computers.size)
        assertEquals("a b", PairPayload.decode(pack(relay, listOf(Raw(2, name = "a\nb".toByteArray())))).computers[0].name)
        assertEquals("2001:db8::1", PairPayload.decode(pack(Raw(1, address = "[2001:db8::1]"), listOf(desk))).relay!!.address)
        assertEquals(12, PairPayload.decode(pack(relay, List(12) { Raw(10 + it) })).computers.size)
        val bad = listOf(
            "", "hello", good.replace(":2:", ":1:"), good.replace(":2:", ":3:"), "$good=", good + "1", good + "A", good.dropLast(8),
            pack(relay, listOf(desk), tail = byteArrayOf(0)), pack(relay, listOf(desk), flags = 3), pack(null, listOf(desk)),
            pack(relay, listOf(desk), count = 0), pack(relay, List(13) { Raw(10 + it) }), pack(relay, listOf(desk, desk)),
            pack(relay, listOf(Raw(1, key = 9))), pack(relay, listOf(Raw(9, key = 101))),
            pack(Raw(1, address = "evil/path"), listOf(desk)), pack(Raw(1, address = "user@host"), listOf(desk)), pack(Raw(1, address = ""), listOf(desk)),
            pack(Raw(1, address = "caf\u00e9"), listOf(desk)), pack(Raw(1, address = "192.0.2.10", port = 0), listOf(desk)),
            pack(Raw(1, address = "192.0.2.10", invite = ByteArray(17) { -1 }), listOf(desk)),
            pack(relay, listOf(Raw(2, name = ByteArray(61) { 0x41 }))), pack(relay, listOf(Raw(2, name = byteArrayOf(0x41, -1)))),
            pack(relay, listOf(Raw(2, kind = 4))), pack(relay, listOf(Raw(2, kind = 2))), pack(relay, listOf(Raw(2, kind = 0, address = "192.0.2.11"))),
            "AGENTDECK-PAIR:2:" + "A".repeat(5000),
        )
        bad.forEach { text -> assertCode("invalidData") { PairPayload.decode(text) } }
    }

    @Test
    fun `hex both ways`() {
        assertArrayEquals(byteArrayOf(0, 127, -128, -1), "007f80ff".hexToBytes())
        assertEquals("007f80ff", byteArrayOf(0, 127, -128, -1).toHex())
    }
}
