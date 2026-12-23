package com.mitrevstudio.agentdeck.voice.store

import com.mitrevstudio.agentdeck.voice.link.Peer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneKeysTest {
    private class Store : Secrets {
        val kept = HashMap<String, String>()
        var failures = 0
        override fun get(name: String): String? {
            if (name !in kept) return null
            if (failures > 0) { failures--; error("keystore busy") }
            return kept[name]
        }
        override fun put(name: String, value: String) { kept[name] = value }
        override fun clear() = kept.clear()
    }

    private val peer = Peer("pc", "aa", "Demo computer", "desktop")
    private val store = Store()
    private fun open() = PhoneKeys(store, pause = {})

    @Test fun `the phone stays who it was`() {
        val first = open(); assertTrue(first.keep(listOf(peer)))
        val again = open()
        assertEquals(first.identity, again.identity); assertEquals(listOf(peer), again.peers); assertFalse(again.unreadable)
    }
    @Test fun `a passing failure is tried again`() {
        val first = open(); first.keep(listOf(peer)); store.failures = 2
        assertEquals(first.identity, open().identity)
    }
    @Test fun `a lasting one never replaces what is there`() {
        val first = open(); first.keep(listOf(peer)); store.failures = 1_000
        val before = store.kept.toMap()
        val now = open()
        assertTrue(now.unreadable); assertTrue(now.peers.isEmpty())
        assertFalse("nothing to keep", now.keep(emptyList()))
        assertEquals(before, store.kept)
        store.failures = 0
        assertEquals("the next start has it all", first.identity, open().identity)
    }
    @Test fun `until the user pairs anew`() {
        val first = open(); first.keep(listOf(peer)); store.failures = 1_000
        val now = open(); store.failures = 0
        assertTrue(now.keep(listOf(peer))); assertFalse(now.unreadable)
        assertEquals(now.identity, open().identity); assertNotEquals(first.identity, open().identity)
    }
}
