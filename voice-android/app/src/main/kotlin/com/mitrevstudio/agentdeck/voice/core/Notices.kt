package com.mitrevstudio.agentdeck.voice.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * What the sessions of the home computer did, from the lists it pushes (`live`): one that ended a turn, one that
 * waits for the user. Only the title is ever used; nothing here sees what a session says.
 *
 * As in the desktop's own watcher: the first list is where things stand and no news; a turn's end counts only if the
 * session is still idle [SETTLE_MS] later (one that goes on by itself is no answer); an idle session with a working
 * subagent works.
 */
class Notices {
    data class News(val finished: List<String>, val waiting: List<String>) {
        val empty get() = finished.isEmpty() && waiting.isEmpty()
    }

    private class Seen(var status: String, var idleSince: Long? = null, var waitingFor: String = "")

    private var first = true
    private val seen = HashMap<String, Seen>()
    private var titles = emptyMap<String, String>()

    /** A new link, or another computer: what is found there is no news. */
    fun reset() { first = true; seen.clear(); titles = emptyMap() }

    /** The computer's snapshot (`sessions.list`, or the `data` event): titles only. */
    fun titles(snapshot: JsonElement?) {
        val sessions = snapshot.obj()?.get("sessions").array() ?: return
        titles = sessions.mapNotNull { it.obj() }.associate { key(it) to clean(it.text("title")) }.filterValues { it.isNotEmpty() }
    }

    /** → the titles of sessions that wait for the user as of this list. Ends of turns come from [settled]. */
    fun live(list: JsonArray, now: Long): News {
        val waiting = ArrayList<String>()
        val present = HashSet<String>()
        for (e in list) {
            val l = e.obj() ?: continue
            if (l.text("agent").isEmpty() || l.text("id").isEmpty() || l.flag("unlinked") == true) continue
            val key = key(l)
            present += key
            clean(l.text("name")).let { if (it.isNotEmpty() && key !in titles) titles = titles + (key to it) }
            val status = status(l)
            val old = seen[key]
            if (old == null) {
                seen[key] = Seen(status, waitingFor = l.text("waitingFor"))
                if (!first && status == "waiting") waiting += title(key)
                continue
            }
            when (status) {
                "waiting" -> {
                    if (old.status != "waiting" || old.waitingFor != l.text("waitingFor")) waiting += title(key)
                    old.idleSince = null
                }
                "idle" -> if (old.status == "busy") old.idleSince = now
                else -> old.idleSince = null
            }
            old.status = status
            old.waitingFor = l.text("waitingFor")
        }
        seen.keys.retainAll(present)
        first = false
        return News(emptyList(), waiting)
    }

    /** The turns that ended [SETTLE_MS] ago or more, each told once. */
    fun settled(now: Long): News {
        val done = seen.filterValues { s -> s.idleSince?.let { now - it >= SETTLE_MS } == true }
        done.values.forEach { it.idleSince = null }
        return News(done.keys.map(::title), emptyList())
    }

    val unsettled: Boolean get() = seen.values.any { it.idleSince != null }

    private fun title(key: String) = titles[key].orEmpty()
    private fun key(o: JsonObject) = "${o.text("agent")}:${o.text("id")}"

    private fun status(l: JsonObject): String {
        val s = l.text("status")
        val helper = l["subagents"].array()?.any { it.obj()?.flag("working") == true } == true
        return if (s == "idle" && helper) "busy" else s
    }

    companion object {
        const val SETTLE_MS = 1_200L
        private const val MAX_TITLE = 80
        private const val MAX_BY_TITLE = 3

        /** As it can be said: one line, not too long. */
        fun clean(title: String) = title.replace(Regex("\\s+"), " ").trim().let { if (it.length > MAX_TITLE) it.take(MAX_TITLE).substringBeforeLast(' ') else it }

        /** Each by its title while there are few. */
        fun phrases(items: List<com.mitrevstudio.agentdeck.voice.core.News>): List<Phrase> =
            if (items.size > MAX_BY_TITLE) listOf(Phrase.Several(items.count { !it.waiting }, items.count { it.waiting }))
            else items.map { if (it.waiting) Phrase.Waiting(it.title) else Phrase.Finished(it.title) }

        fun phrase(news: News): Phrase? = when {
            news.empty -> null
            news.finished.size == 1 && news.waiting.isEmpty() -> Phrase.Finished(news.finished.single())
            news.waiting.size == 1 && news.finished.isEmpty() -> Phrase.Waiting(news.waiting.single())
            else -> Phrase.Several(news.finished.size, news.waiting.size)
        }
    }
}
