package com.mitrevstudio.agentdeck.voice.store

import android.content.Context
import androidx.core.content.edit
import com.mitrevstudio.agentdeck.voice.core.SavedWatch
import com.mitrevstudio.agentdeck.voice.core.WatchStore

/** An id the computer made up and the computer's own: nothing of what is watched. */
class Watches(context: Context) : WatchStore {
    private val prefs = context.getSharedPreferences("watch", Context.MODE_PRIVATE)

    override var watch: SavedWatch?
        get() {
            val node = prefs.getString("node", null) ?: return null
            val id = prefs.getString("id", null) ?: return null
            return SavedWatch(node, id).takeIf { System.currentTimeMillis() - prefs.getLong("at", 0) in 0..LONGEST_MS }
        }
        set(value) = prefs.edit {
            clear()
            if (value != null) { putString("node", value.node); putString("id", value.id); putLong("at", System.currentTimeMillis()) }
        }

    /** The computer ends it after 8 hours. */
    private companion object { const val LONGEST_MS = 9 * 60 * 60 * 1000L }
}
