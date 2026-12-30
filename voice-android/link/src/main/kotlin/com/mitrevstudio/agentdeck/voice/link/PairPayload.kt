package com.mitrevstudio.agentdeck.voice.link

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException

private const val PREFIX = "AGENTDECK-PAIR:2:"
private const val MAX_TEXT = 4096
private const val MAX_COMPUTERS = 12 // src/mesh/pair-code.js MAX_NODES
private const val INVITE_BITS = 130
private const val BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
private const val CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** A host name, an IPv4 or an IPv6 address (bare or in brackets): nothing that could make a URL say more. */
private val ADDRESS = Regex("""[^\s/?#@\[\]]+|\[[0-9a-fA-F:.]+]""")
private val CONTROL = Regex("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]")

internal fun isAddress(address: String) = address.length <= 255 && ADDRESS.matches(address)

/**
 * What the QR code of "Add phone" carries (src/mesh/pair-code.js documents the layout): the relay to dial, if any, and
 * the computers to pair with. Each names the node's id, its Noise key - the only one the phone will pair with - and a
 * one-time invite.
 */
internal class PairPayload(val relay: Entry?, val computers: List<Entry>) {
    /** [address] and [port] are set for a node that is dialled directly ("" and 0 otherwise). */
    class Entry(
        val id: String,
        val key: String,
        val invite: String,
        val name: String,
        val kind: String,
        val address: String,
        val port: Int,
    )

    companion object {
        /** Case and white space do not matter (wrapped lines get pasted); everything else is strict. */
        fun decode(text: String): PairPayload {
            if (text.length > 2 * MAX_TEXT) throw invalid("too long")
            val compact = text.filterNot { it.isWhitespace() || it == '\uFEFF' }.uppercase()
            if (compact.length > MAX_TEXT) throw invalid("too long")
            if (!compact.startsWith(PREFIX)) {
                val otherVersion = Regex("AGENTDECK-PAIR:[0-9]+:.*").matches(compact)
                throw invalid(if (otherVersion) "made by another AgentDeck version" else "no $PREFIX in front")
            }
            return Reader(base32(compact.substring(PREFIX.length))).payload()
        }

        private fun base32(text: String): ByteArray {
            if (text.length % 8 in setOf(1, 3, 6)) throw invalid("not base32")
            val out = ByteArray(text.length * 5 / 8)
            var bits = 0
            var value = 0
            var at = 0
            for (ch in text) {
                val digit = BASE32.indexOf(ch)
                if (digit < 0) throw invalid("not base32")
                value = (value shl 5) or digit
                bits += 5
                if (bits >= 8) {
                    bits -= 8
                    out[at++] = (value shr bits).toByte()
                }
                value = value and ((1 shl bits) - 1)
            }
            if (value != 0) throw invalid("not base32") // one spelling of the bytes: the unused bits are 0
            return out
        }
    }

    private class Reader(private val bytes: ByteArray) {
        private var at = 0

        fun payload(): PairPayload {
            val flags = byte()
            val count = byte()
            if (flags and 1.inv() != 0) throw invalid("unknown flags")
            if (count !in 1..MAX_COMPUTERS) throw invalid("it must hold 1 to $MAX_COMPUTERS computers")
            val relay = if (flags and 1 != 0) entry { "host" to true } else null
            val computers = List(count) {
                entry {
                    val kind = byte()
                    if (kind and 3.inv() != 0) throw invalid("unknown kind bits")
                    (if (kind and 1 != 0) "host" else "desktop") to (kind and 2 != 0)
                }
            }
            if (at != bytes.size) throw invalid("something after the end")
            if (relay == null && computers.any { it.address.isEmpty() }) throw invalid("no relay and no address")
            val all = listOfNotNull(relay) + computers
            if (all.distinctBy { it.id }.size != all.size || all.distinctBy { it.key }.size != all.size) throw invalid("a node twice")
            return PairPayload(relay, computers)
        }

        /** A node, what [kind] reads after it (its kind, whether an address follows), and its address. */
        private fun entry(kind: () -> Pair<String, Boolean>): Entry {
            val id = take(32).toHex()
            val key = take(32).toHex()
            val invite = invite(take(17))
            val name = name(take(byte()))
            val (kindName, hasAddress) = kind()
            val address = if (hasAddress) address() else ""
            val port = if (hasAddress) (byte() shl 8) or byte() else 0
            if (hasAddress && port == 0) throw invalid("a bad port")
            return Entry(id, key, invite, name, kindName, address, port)
        }

        private fun invite(raw: ByteArray): String {
            val number = BigInteger(1, raw)
            if (number.bitLength() > INVITE_BITS) throw invalid("a bad invite")
            return String(CharArray(INVITE_BITS / 5) { i -> CROCKFORD[number.shiftRight(5 * i).toInt() and 31] })
        }

        private fun name(utf8: ByteArray): String {
            val name = try {
                Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(utf8)).toString()
            } catch (_: CharacterCodingException) {
                throw invalid("a bad name")
            }
            if (name.length > MAX_NAME) throw invalid("a bad name")
            return name.replace(CONTROL, " ")
        }

        private fun address(): String {
            val raw = take(byte())
            if (raw.isEmpty() || raw.any { it !in 0x21..0x7e }) throw invalid("a bad address")
            val address = String(raw, Charsets.US_ASCII)
            if (!isAddress(address)) throw invalid("a bad address")
            return address.removeSurrounding("[", "]")
        }

        private fun byte() = take(1)[0].toInt() and 255

        private fun take(size: Int): ByteArray {
            if (size > bytes.size - at) throw invalid("cut short")
            return bytes.copyOfRange(at, at + size).also { at += size }
        }
    }
}

private fun invalid(message: String) = LinkException("invalidData", "Not an AgentDeck pairing code: $message.")
