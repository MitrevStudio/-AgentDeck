package com.mitrevstudio.agentdeck.voice.store

import com.mitrevstudio.agentdeck.voice.link.Identity
import com.mitrevstudio.agentdeck.voice.link.Peer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** Where the entries are; [SecretStore] outside the tests. */
interface Secrets {
    /** Null: there is no such entry. Fails when there is one and it cannot be read. */
    fun get(name: String): String?
    fun put(name: String, value: String)
    /** Everything, with the key that opened it. */
    fun clear()
}

/**
 * Who this phone is to the computers, and which they are. The Keystore fails now and then for no lasting reason, so a
 * failure is tried again; and what still cannot be read is left as it is: with a new key in its place every computer
 * would have to be paired again, and nobody would know why. It is replaced only when the user pairs anew ([keep]).
 */
class PhoneKeys(private val secrets: Secrets, private val pause: (Int) -> Unit = { Thread.sleep(150L * it) }, private val log: (String) -> Unit = {}) {
    val identity: Identity
    val peers: List<Peer>
    /** There is a pairing and it does not open: [identity] is only for now and not kept. */
    @Volatile var unreadable = false
        private set

    init {
        val read = runCatching { stubborn { readIdentity() to readPeers() } }.onFailure { log("the keys could not be read: ${it.javaClass.simpleName}") }
        val kept = read.getOrNull()?.first
        unreadable = read.isFailure
        identity = kept ?: Identity.generate()
        peers = if (kept == null) emptyList() else read.getOrNull()?.second.orEmpty()
        if (kept == null && !unreadable) runCatching { stubborn { writeIdentity() } }.onFailure { log("the key could not be kept: ${it.javaClass.simpleName}") }
    }

    /** → whether the computers are kept. */
    @Synchronized
    fun keep(list: List<Peer>): Boolean = runCatching {
        if (unreadable) {
            if (list.isEmpty()) return@runCatching false // not a pairing: the old one stays, it may open the next time
            secrets.clear()
            writeIdentity()
            unreadable = false
        }
        stubborn {
            if (secrets.get(IDENTITY) == null) writeIdentity()
            secrets.put(PEERS, Json.encodeToString(ListSerializer(Peer.serializer()), list))
        }
        true
    }.onFailure { log("the computers could not be kept: ${it.javaClass.simpleName}") }.getOrDefault(false)

    private fun <T> stubborn(block: () -> T): T {
        for (n in 1 until TRIES) try { return block() } catch (_: Exception) { pause(n) }
        return block()
    }

    private fun writeIdentity() =
        secrets.put(IDENTITY, buildJsonObject { put("public", identity.publicKeyHex); put("private", identity.privateKeyHex) }.toString())

    private fun readIdentity(): Identity? = secrets.get(IDENTITY)?.let { text ->
        val o = Json.parseToJsonElement(text).jsonObject
        Identity((o.getValue("public") as JsonPrimitive).content, (o.getValue("private") as JsonPrimitive).content)
    }

    private fun readPeers(): List<Peer> = secrets.get(PEERS)?.let { LENIENT.decodeFromString(ListSerializer(Peer.serializer()), it) }.orEmpty()

    private companion object {
        const val IDENTITY = "identity"
        const val PEERS = "peers"
        const val TRIES = 4
        val LENIENT = Json { ignoreUnknownKeys = true }
    }
}
