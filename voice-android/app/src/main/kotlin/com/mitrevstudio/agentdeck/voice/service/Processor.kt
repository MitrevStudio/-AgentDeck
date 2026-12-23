package com.mitrevstudio.agentdeck.voice.service

import android.content.Context
import android.os.PowerManager
import android.os.SystemClock
import com.mitrevstudio.agentdeck.voice.core.Awake

/**
 * The processor, kept on for as long as something has to be done during a watch, and let sleep in between: a packet
 * from the computer wakes it, and whoever handles that packet asks for more time here.
 */
class Processor(context: Context) : Awake {
    private val lock = context.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AgentDeckVoice:watch").apply { setReferenceCounted(false) }
    private var until = 0L

    @Synchronized
    override fun stay(ms: Long) {
        val end = SystemClock.elapsedRealtime() + ms
        if (lock.isHeld && end <= until) return // a shorter time would end the longer one
        until = end
        lock.acquire(ms)
    }
}
