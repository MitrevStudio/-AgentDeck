package com.mitrevstudio.agentdeck.voice.link

import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** This phone: its X25519 static key. The private half is secret; it is kept out of [toString] on purpose. */
data class Identity(val publicKeyHex: String, val privateKeyHex: String) {
    /** The node id the computers know the phone by. */
    val id: String get() = nodeIdOf(publicKeyHex.hexToBytes())

    override fun toString() = "Identity($publicKeyHex)"

    internal fun keyPair(): KeyPair {
        require(publicKeyHex.isHex32() && privateKeyHex.isHex32()) { "not a keypair" }
        val pair = KeyPair(privateKeyHex.hexToBytes())
        require(pair.publicKey.toHex() == publicKeyHex) { "the public key does not match" }
        return pair
    }

    companion object {
        fun generate(): Identity = KeyPair.generate().run { Identity(publicKey.toHex(), privateKey.toHex()) }
    }
}

/**
 * A paired node. [id] is its certificate fingerprint, [key] its Noise public key (both 64 hex), [kind] "desktop" or
 * "host". [address] and [port] are set when it is dialled directly; without them it is reached through a node that is.
 */
@Serializable
data class Peer(
    val id: String,
    val key: String,
    val name: String,
    val kind: String,
    val address: String = "",
    val port: Int = 0,
    val pairedAt: Long = 0,
)

/**
 * A paired node as it is now. [via] is the id of the node its tunnel goes through ("" when linked directly), [relayOnly]
 * a relay that serves nothing itself, [outdated] a linked computer whose AgentDeck is behind this app.
 *
 * [error], "" when online: `unreachable`, `noHub` (nothing left to reach it through: pair it again), `unpaired` (it does
 * not know this phone any more), `nodeOutdated`, `appOutdated`, `wrongNode`, `handshake`, `closed`, `timeout`.
 */
data class Node(
    val id: String,
    val name: String,
    val kind: String,
    val online: Boolean,
    val error: String,
    val via: String,
    val direct: Boolean,
    val relayOnly: Boolean,
    val outdated: Boolean,
)

/** [code] is stable and meant for the program: one of this module's or whatever the node answered. */
class LinkException(val code: String, message: String) : Exception(message)

data class LinkEvent(val node: String, val name: String, val data: JsonElement)

/** The phone's side of the mesh. Every function may be called from any thread. */
interface MeshClient {
    val nodes: StateFlow<List<Node>>

    /**
     * What the nodes tell, in order. An event nobody collects at that moment is gone. A collector that falls far behind
     * loses other events, but never a "voice" one while the link stays up: should even those pile up without end, the
     * link is closed instead.
     */
    val events: SharedFlow<LinkEvent>

    /** Dials every paired node and keeps the links, until [stop]. */
    fun start()
    fun stop()

    /** In the background: nothing is dialled; links that are up stay while they last. */
    fun pause()

    /** Dialling goes on, at once. */
    fun resume()

    /**
     * After a network change: what is not linked is dialled now, links that are up are probed and made again unless they
     * answer within a few seconds, and those to the nodes in [drop] are made again without asking.
     */
    fun retryNow(drop: List<String> = emptyList())

    /** Fails with `offline`, `closed`, `timeout`, or the code the node answered with. */
    suspend fun call(
        node: String,
        method: String,
        params: JsonObject = JsonObject(emptyMap()),
        timeoutMs: Long = 15_000,
    ): JsonElement

    /**
     * Pairs with everything a QR code or pasted text names. One that fails does not stop the others. Returns the nodes
     * paired now (a relay included, first; those already linked too); fails when not one computer could be paired.
     *
     * Codes, also of [pairDirect]: `wrongCode`, `inviteExpired`, `pairLater`, `pairBusy`, `pairUnproven`, `wrongKey`,
     * `wrongNode`, `invalidData`, `nodeOutdated`, `unreachable`, `timeout`, `closed`, `handshake`.
     */
    suspend fun pairAll(payload: String): List<Peer>

    /** Pairs with the node at an address by the code it shows (a computer's six digits, a relay's long code). */
    suspend fun pairDirect(address: String, port: Int, code: String): Peer

    /** Drops a node; it hears so when it is linked. */
    suspend fun forget(node: String)
}

/**
 * [peers]: as last given to [onPeersChanged], which gets the whole list after every change, one call at a time on an IO
 * thread; pairing and forgetting return only after it did. [log] gets diagnostics without secrets, from any thread.
 * Fails with IllegalArgumentException when the keys of [identity] do not belong together.
 */
fun createMeshClient(
    identity: Identity,
    peers: List<Peer>,
    name: String,
    version: String,
    onPeersChanged: (List<Peer>) -> Unit,
    log: (String) -> Unit,
): MeshClient = MeshClientImpl(identity.keyPair(), peers, name, version, onPeersChanged, log)
